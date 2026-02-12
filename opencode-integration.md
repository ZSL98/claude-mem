# OpenCode Integration: Architecture and Modifications

## Overview

claude-mem was originally designed for Claude Code, which provides a rich hook system via shell scripts triggered at specific lifecycle events. OpenCode is a different AI coding assistant with its own extension mechanism: an in-process plugin system based on `@opencode-ai/plugin`. This document details the architectural differences and the modifications made to bridge the two.

## Claude Code vs OpenCode: Extension Architecture

### Claude Code Hooks

Claude Code uses **shell-based lifecycle hooks** — external processes spawned at specific events:

| Hook Event | Trigger | Claude-mem Handler |
|---|---|---|
| `SessionStart` | New conversation begins | `context.ts` — injects past context |
| `UserPromptSubmit` | User sends a message | `session-init.ts` — initializes session, starts SDK agent |
| `PostToolUse` | After each tool call | `observation.ts` — records tool usage |
| `Summary` | Conversation ends | `summarize.ts` — triggers compaction |
| `SessionEnd` | Session closes | `session-complete.ts` — cleanup |

Each hook runs as a **separate Bun process** (`plugin/scripts/*-hook.js`). Hook input is passed via `stdin` (JSON with `sessionId`, `cwd`, `toolName`, etc.) and output via `stdout` (JSON with `continue`, `suppressOutput`, etc.). The hooks shell out to the worker HTTP API at `localhost:37777`.

Key characteristics:
- **5 discrete lifecycle events** with well-defined contracts
- **Process isolation** — each hook is a fresh process
- **Exit codes matter** — 0 = success, 1 = non-blocking error, 2 = blocking error
- **stdin/stdout protocol** — structured JSON in both directions
- **SDK agent integration** — `session-init.ts` starts the Claude Agent SDK compaction agent

### OpenCode Plugin System

OpenCode uses an **in-process plugin system** — TypeScript functions loaded at startup:

| Hook | Trigger | Equivalent Claude Code Hook |
|---|---|---|
| `chat.message` | User sends a message | `UserPromptSubmit` |
| `tool.execute.before` | Before tool execution | _(no equivalent)_ |
| `tool.execute.after` | After tool execution | `PostToolUse` |
| `experimental.chat.system.transform` | System prompt assembly | `SessionStart` |
| `experimental.session.compacting` | Context compaction | `Summary` |

Key characteristics:
- **Single plugin instance** per project, loaded once at OpenCode startup
- **In-process** — runs inside OpenCode's Bun runtime, no separate process
- **Mutation-based** — hooks receive `(input, output)` and mutate `output` in-place
- **No exit codes** — errors are caught by OpenCode's plugin runtime
- **No SDK agent** — OpenCode handles its own context/compaction

### Key Differences

| Aspect | Claude Code | OpenCode |
|---|---|---|
| Extension model | Shell hooks (external processes) | In-process plugin (TypeScript) |
| Runtime | Separate Bun process per hook | Shared Bun process with OpenCode |
| State persistence | None (process dies after each hook) | Plugin instance lives for session lifetime |
| Tool args in after-hook | Provided in hook input | Must be cached from `before` hook |
| Context injection | Hook returns `additionalContext` string | Pushes to `output.system[]` array |
| Session ID source | `stdin` JSON `sessionId` field | `hookInput.sessionID` parameter |
| Project name | Derived from `cwd` via `getProjectName()` | Derived from `PluginInput.directory` basename |
| SDK agent | Started on session init | Not applicable (OpenCode manages its own) |

## Modifications Made

### 1. New File: `src/plugins/opencode-plugin.ts`

A self-contained OpenCode plugin that replicates Claude Code's hook behavior using OpenCode's plugin API. It communicates with the same claude-mem worker HTTP API at `localhost:37777`.

**Four hooks implemented:**

#### `chat.message` (replaces `UserPromptSubmit` / `session-init.ts`)
- Extracts user prompt text from `output.parts` (filtering for `TextPart` type)
- Calls `POST /api/sessions/init` with `contentSessionId`, `project`, and `prompt`
- Stores `sessionDbId` for subsequent observation recording
- Skips SDK agent initialization (like Cursor integration)

#### `tool.execute.before` (new, no Claude Code equivalent)
- Caches tool arguments by `callID` in an in-memory `Map`
- Necessary because OpenCode's `tool.execute.after` hook only provides output, not input args

#### `tool.execute.after` (replaces `PostToolUse` / `observation.ts`)
- Retrieves cached args from the `before` hook
- Calls `POST /api/sessions/observations` fire-and-forget
- Truncates tool output at 10KB (same as Claude Code)
- Skips meta tools (`__IMPORTANT`, `get_context`)

#### `experimental.chat.system.transform` (replaces `SessionStart` / `context.ts`)
- Calls `GET /api/context/inject?projects={project}`
- Pushes the returned context string into `output.system[]`
- Silently returns nothing if worker is unavailable

**Design decisions:**
- **Self-contained**: No imports from claude-mem internals (runs in OpenCode's process, not claude-mem's)
- **Graceful degradation**: All errors are caught and logged to stderr, never thrown
- **Fire-and-forget observations**: `fetch()` calls for recording are not awaited, preventing latency

### 2. Modified: MCP Server (`src/servers/mcp-server.ts`)

The MCP server was enhanced (in a prior session) with session management and auto-recording for its own tool calls. This is **complementary** to the plugin — the MCP server records `mcp:search`, `mcp:timeline`, etc. while the plugin records `Read`, `Write`, `Edit`, `Bash`, and all other OpenCode tools.

Changes made to the MCP server:
- Added session state variables (`contentSessionId`, `sessionDbId`, `sessionInitialized`)
- Added `ensureSessionInitialized()` — lazy init on first tool call via `POST /api/sessions/init`
- Added `recordObservation()` — fire-and-forget recording via `POST /api/sessions/observations`
- Added `cleanup()` — session completion on SIGTERM/SIGINT via `POST /api/sessions/complete`
- Tool names are prefixed with `mcp:` to distinguish from native OpenCode tool calls
- Reads `CLAUDE_MEM_PROJECT` and `CLAUDE_MEM_CWD` from environment variables

### 3. Modified: `~/.config/opencode/opencode.json`

Added the `plugin` array to the OpenCode config file, which tells OpenCode to load the plugin at startup:

```json
{
  "plugin": [
    "/path/to/claude-mem/src/plugins/opencode-plugin.ts"
  ],
  "mcp": {
    "claude-mem": { ... }
  }
}
```

## Data Flow

```
User sends message in OpenCode
        |
        v
  [chat.message hook]
        |
        +---> POST /api/sessions/init  (worker creates session)
        |
        v
  OpenCode uses tools (Read, Write, Bash, etc.)
        |
        v
  [tool.execute.before hook]  -->  cache args in Map
        |
        v
  [tool.execute.after hook]
        |
        +---> POST /api/sessions/observations  (fire-and-forget)
        |
        v
  (meanwhile, MCP tools also self-record via mcp-server.ts)
        |
        v
  Worker compresses observations into features/facts/decisions
        |
        v
  Next OpenCode session starts
        |
        v
  [experimental.chat.system.transform hook]
        |
        +---> GET /api/context/inject  -->  push to system prompt
```

## Coverage Comparison

| Tool Call Source | Claude Code | OpenCode (before) | OpenCode (after) |
|---|---|---|---|
| Native tools (Read, Write, Edit, Bash) | Captured via `PostToolUse` hook | Not captured | Captured via plugin `tool.execute.after` |
| MCP tools (search, timeline, save_memory) | Captured via `PostToolUse` hook | Captured via MCP server auto-recording | Captured via both MCP server and plugin |
| User prompts | Captured via `UserPromptSubmit` hook | Not captured | Captured via plugin `chat.message` |
| Context injection | Via `SessionStart` hook | Not available | Via plugin `experimental.chat.system.transform` |

The combination of the plugin + MCP server changes gives OpenCode near-parity with Claude Code's observability.
