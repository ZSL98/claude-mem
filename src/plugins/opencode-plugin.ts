/**
 * OpenCode Plugin for claude-mem Auto-Recording
 *
 * Gives claude-mem full observability into OpenCode sessions by:
 * 1. Capturing user prompts → initializing claude-mem sessions
 * 2. Capturing all tool calls → recording observations
 * 3. Injecting past context → system prompt augmentation
 *
 * Loaded by OpenCode via the `plugin` config array in opencode.json.
 * Runs inside OpenCode's Bun process — fully self-contained, no claude-mem imports.
 */

import type { Plugin } from '@opencode-ai/plugin';
import { basename } from 'path';

const WORKER_PORT = process.env.CLAUDE_MEM_WORKER_PORT || '37777';
const WORKER_URL = `http://127.0.0.1:${WORKER_PORT}`;

// Per-plugin-instance state (OpenCode creates one instance per project)
let sessionInitialized = false;
let sessionDbId: number | null = null;
const pendingArgs = new Map<string, any>();

// Tools to skip recording (meta tools / self-referential)
const SKIP_TOOLS = new Set([
  'mcp__plugin_claude-mem_mcp-search____IMPORTANT',
  'mcp__plugin_claude-mem_mcp-search__get_context',
]);

/**
 * Check if the worker is reachable. Returns false if unavailable.
 */
async function isWorkerAvailable(): Promise<boolean> {
  try {
    const res = await fetch(`${WORKER_URL}/api/health`);
    return res.ok;
  } catch {
    return false;
  }
}

/**
 * Initialize a claude-mem session with the user's actual prompt.
 * Mirrors session-init.ts handler but skips SDK agent init (like Cursor).
 */
async function initSession(
  contentSessionId: string,
  project: string,
  prompt: string
): Promise<void> {
  if (sessionInitialized) return;
  sessionInitialized = true; // Set early to prevent concurrent inits

  try {
    const res = await fetch(`${WORKER_URL}/api/sessions/init`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contentSessionId,
        project,
        prompt: prompt || '[OpenCode session]',
      }),
    });

    if (!res.ok) {
      console.error(`[claude-mem] Session init failed: ${res.status}`);
      return;
    }

    const result = (await res.json()) as {
      sessionDbId: number;
      promptNumber: number;
    };
    sessionDbId = result.sessionDbId;
  } catch (err) {
    console.error('[claude-mem] Session init error:', err);
  }
}

/**
 * Fire-and-forget observation recording.
 * Mirrors observation.ts handler — sends tool usage to worker for storage.
 */
function recordObservation(
  contentSessionId: string,
  toolName: string,
  toolInput: any,
  toolOutput: string | undefined,
  cwd: string
): void {
  if (sessionDbId === null) return;
  if (SKIP_TOOLS.has(toolName)) return;

  // Truncate output to 10KB
  const outputStr = typeof toolOutput === 'string' ? toolOutput : JSON.stringify(toolOutput ?? '');
  const truncated =
    outputStr.length > 10240
      ? outputStr.substring(0, 10240) + '\n... [truncated]'
      : outputStr;

  // Fire-and-forget
  fetch(`${WORKER_URL}/api/sessions/observations`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      contentSessionId,
      tool_name: toolName,
      tool_input: typeof toolInput === 'string' ? toolInput : JSON.stringify(toolInput),
      tool_response: truncated,
      cwd,
    }),
  }).catch((err) => {
    console.error('[claude-mem] Observation recording failed:', err);
  });
}

/**
 * Fetch past session context from the worker for system prompt injection.
 */
async function fetchContext(project: string): Promise<string | null> {
  try {
    const url = `${WORKER_URL}/api/context/inject?projects=${encodeURIComponent(project)}`;
    const res = await fetch(url);
    if (!res.ok) return null;
    const text = await res.text();
    return text.trim() || null;
  } catch {
    return null;
  }
}

const plugin: Plugin = async (input) => {
  const projectName =
    process.env.CLAUDE_MEM_PROJECT || basename(input.directory);
  const cwd = input.directory;

  // Check worker availability at plugin load time
  const available = await isWorkerAvailable();
  if (!available) {
    console.error(
      '[claude-mem] Worker not available at startup. Plugin will retry on each hook call.'
    );
  }

  return {
    /**
     * chat.message — Called when the user sends a message.
     * Initializes the claude-mem session with the actual user prompt.
     */
    'chat.message': async (hookInput, output) => {
      // Extract text from parts (TextPart has type: "text" and text field)
      const textParts = output.parts
        .filter((p: any) => p.type === 'text' && p.text)
        .map((p: any) => p.text as string);
      const prompt = textParts.join('\n').trim();

      await initSession(hookInput.sessionID, projectName, prompt);
    },

    /**
     * tool.execute.before — Cache tool arguments by callID.
     * The after hook only receives output, not input args.
     */
    'tool.execute.before': async (hookInput, output) => {
      pendingArgs.set(hookInput.callID, output.args);
    },

    /**
     * tool.execute.after — Record tool execution as a claude-mem observation.
     * Combines cached args from before hook with the tool output.
     */
    'tool.execute.after': async (hookInput, output) => {
      const args = pendingArgs.get(hookInput.callID);
      pendingArgs.delete(hookInput.callID);

      // Ensure session is initialized (in case chat.message hasn't fired yet)
      if (!sessionInitialized) {
        await initSession(hookInput.sessionID, projectName, '[OpenCode session]');
      }

      recordObservation(
        hookInput.sessionID,
        hookInput.tool,
        args,
        output.output,
        cwd
      );
    },

    /**
     * experimental.chat.system.transform — Inject past context into the system prompt.
     * Same as Claude Code's SessionStart hook context injection.
     */
    'experimental.chat.system.transform': async (_hookInput, output) => {
      const context = await fetchContext(projectName);
      if (context) {
        output.system.push(context);
      }
    },
  };
};

export default plugin;
