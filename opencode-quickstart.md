# Quick Start: claude-mem with OpenCode

Get persistent cross-session memory working in OpenCode in 3 steps.

## Prerequisites

- [OpenCode](https://opencode.ai) installed (v1.1.60+)
- [Bun](https://bun.sh) installed
- claude-mem repository cloned locally
- claude-mem worker service running on port 37777

## Step 1: Start the Worker

The worker service handles all database operations, AI compaction, and context generation.

```bash
cd /path/to/claude-mem
npm run worker:restart
```

Verify it's running:

```bash
curl http://127.0.0.1:37777/api/health
```

## Step 2: Configure OpenCode

Edit (or create) `~/.config/opencode/opencode.json`:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugin": [
    "/path/to/claude-mem/src/plugins/opencode-plugin.ts"
  ],
  "mcp": {
    "claude-mem": {
      "type": "local",
      "command": ["bun", "run", "/path/to/claude-mem/src/servers/mcp-server.ts"],
      "enabled": true,
      "environment": {
        "CLAUDE_MEM_DATA_DIR": "~/.claude-mem",
        "CLAUDE_MEM_PROJECT": "your-project-name",
        "CLAUDE_MEM_CWD": "/path/to/your/project"
      }
    }
  }
}
```

Replace `/path/to/claude-mem` with the actual path to your claude-mem repository, and set `CLAUDE_MEM_PROJECT`/`CLAUDE_MEM_CWD` to match your project.

**What each section does:**

- `plugin` — Loads the OpenCode plugin that auto-records all tool calls and injects past context into new sessions
- `mcp.claude-mem` — Runs the MCP server that provides `search`, `timeline`, `get_observations`, and `save_memory` tools directly to the LLM

## Step 3: Restart OpenCode

Restart OpenCode to load the new configuration. The plugin initializes when OpenCode starts and runs for the duration of the session.

## What Happens Automatically

Once configured, the following happens without any manual intervention:

1. **Session initialization** — When you send your first message, the plugin creates a claude-mem session with your actual prompt text

2. **Tool observation recording** — Every tool OpenCode uses (Read, Write, Edit, Bash, Glob, Grep, etc.) is recorded as an observation in claude-mem's database

3. **Context injection** — When a new session starts, relevant past context (recent sessions, decisions, discoveries) is automatically injected into the system prompt

4. **MCP tool recording** — When the LLM uses claude-mem's MCP tools (search, timeline), those calls are also recorded by the MCP server

## Using Memory Search Tools

The MCP integration gives the LLM direct access to claude-mem's memory search. These tools are available in conversation:

### `search` — Find past observations
```
search(query="authentication bug", limit=10, project="my-project")
```

### `timeline` — Get context around a result
```
timeline(anchor=12345, depth_before=3, depth_after=3)
```

### `get_observations` — Fetch full details
```
get_observations(ids=[12345, 12346, 12347])
```

### `save_memory` — Store a manual note
```
save_memory(text="The auth service uses JWT with RS256 signing", title="Auth Architecture")
```

### `get_context` — Load session history
```
get_context(project="my-project")
```

The recommended workflow follows a 3-layer pattern: search first (cheap), then timeline for context, then fetch full details only for relevant IDs.

## Viewing Recorded Data

Open the viewer UI in your browser:

```
http://localhost:37777/
```

This shows all recorded sessions, observations, features, and facts across both Claude Code and OpenCode sessions.

## Troubleshooting

### Plugin not loading

Check that the file path in `opencode.json` is absolute and correct:

```bash
ls /path/to/claude-mem/src/plugins/opencode-plugin.ts
```

OpenCode uses Bun to load `.ts` files directly — no build step needed.

### No observations appearing

1. Check that the worker is running: `curl http://127.0.0.1:37777/api/health`
2. Check OpenCode's stderr output for `[claude-mem]` prefixed messages
3. Verify `CLAUDE_MEM_PROJECT` in the MCP environment matches your project name

### Context not injecting

The `experimental.chat.system.transform` hook injects context silently. If no past context exists for the project, nothing is injected. Use the viewer at `http://localhost:37777/` to verify observations are being recorded.

### Worker port conflict

If port 37777 is in use, set a custom port:

```json
{
  "mcp": {
    "claude-mem": {
      "environment": {
        "CLAUDE_MEM_WORKER_PORT": "38888"
      }
    }
  }
}
```

The plugin also reads `CLAUDE_MEM_WORKER_PORT` from the environment. You may need to set it in your shell profile or pass it via OpenCode's `shell.env` hook.

## Architecture

```
OpenCode
  |
  +-- Plugin (opencode-plugin.ts)          -- auto-records ALL tool calls
  |     |
  |     +-- POST /api/sessions/init        -- session creation
  |     +-- POST /api/sessions/observations -- tool recording
  |     +-- GET  /api/context/inject       -- context injection
  |
  +-- MCP Server (mcp-server.ts)           -- provides search/save tools to LLM
        |
        +-- search, timeline, get_observations, save_memory, get_context
        +-- self-records MCP tool calls with mcp: prefix
        |
        v
  Worker Service (localhost:37777)
        |
        +-- SQLite database (~/.claude-mem/claude-mem.db)
        +-- Chroma vector store (~/.claude-mem/chroma/)
        +-- SDK agent for observation compaction
```

The plugin and MCP server are complementary: the plugin captures native OpenCode tool calls (Read, Write, Bash, etc.) while the MCP server captures its own tool calls (search, timeline, etc.) and provides the LLM with direct memory access.
