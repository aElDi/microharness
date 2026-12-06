import fs from "node:fs";
import path from "node:path";
import type { AdapterInitOptions } from "./opencode.ts";

interface GrokHookCommand {
  type: "command";
  command: string;
  timeout?: number;
}

interface GrokHookRule {
  matcher?: string;
  hooks: GrokHookCommand[];
}

interface GrokHooksFile {
  hooks: Record<string, GrokHookRule[]>;
}

export interface GrokInitResult {
  agent: "grok";
  hooksPath: string;
  created: boolean;
  events: string[];
  notes: string[];
}

const HOOK_SIGNATURE = "hook grok";

/**
 * Idempotently create or update `.grok/hooks/microharness.json` for Grok CLI / Grok Build.
 * Because Grok loads all `*.json` files under `.grok/hooks/`, MicroHarness owns a dedicated
 * hook file without touching any other user hook files.
 */
export function initGrokAdapter(
  repoRoot: string,
  options: AdapterInitOptions = {},
): GrokInitResult {
  const absRoot = path.resolve(repoRoot);
  const hooksPath = path.join(absRoot, ".grok", "hooks", "microharness.json");
  const cmdPrefix = options.commandPrefix ?? "microharness";
  const traceFlag = options.traceFile ? ` --trace "${options.traceFile}"` : "";

  const created = !fs.existsSync(hooksPath);

  const payload: GrokHooksFile = {
    hooks: {
      PreToolUse: [
        {
          matcher: "Edit|Write|MultiEdit|Read|Bash|str_replace_editor|create_file",
          hooks: [
            {
              type: "command",
              command: `${cmdPrefix} ${HOOK_SIGNATURE} pre-tool${traceFlag}`,
              timeout: 15,
            },
          ],
        },
      ],
      PostToolUse: [
        {
          matcher: "Edit|Write|MultiEdit|Bash|str_replace_editor|create_file",
          hooks: [
            {
              type: "command",
              command: `${cmdPrefix} ${HOOK_SIGNATURE} post-tool${traceFlag}`,
              timeout: 30,
            },
          ],
        },
      ],
      Stop: [
        {
          hooks: [
            {
              type: "command",
              command: `${cmdPrefix} ${HOOK_SIGNATURE} stop${traceFlag}`,
              timeout: 120,
            },
          ],
        },
      ],
    },
  };

  fs.mkdirSync(path.dirname(hooksPath), { recursive: true });
  fs.writeFileSync(hooksPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");

  return {
    agent: "grok",
    hooksPath,
    created,
    events: ["PreToolUse", "PostToolUse", "Stop"],
    notes: [
      "Approve project hooks in Grok CLI via `/hooks-trust` (or launch with `--trust`), and inspect with `grok inspect`.",
    ],
  };
}
