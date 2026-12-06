import fs from "node:fs";
import path from "node:path";
import type { AdapterInitOptions } from "./opencode.ts";

interface CodexHookCommand {
  type: "command";
  command: string;
  statusMessage?: string;
  timeout?: number;
}

interface CodexHookRule {
  matcher?: string;
  hooks: CodexHookCommand[];
}

interface CodexHooksFile {
  hooks?: Record<string, CodexHookRule[]>;
  [key: string]: unknown;
}

export interface CodexInitResult {
  agent: "codex";
  hooksPath: string;
  created: boolean;
  added: string[];
  updated: string[];
  notes: string[];
}

const HOOK_SIGNATURE = "hook codex";

/**
 * Idempotently create or update `.codex/hooks.json` for OpenAI Codex CLI
 * without overwriting unrelated project hooks.
 */
export function initCodexAdapter(
  repoRoot: string,
  options: AdapterInitOptions = {},
): CodexInitResult {
  const absRoot = path.resolve(repoRoot);
  const hooksPath = path.join(absRoot, ".codex", "hooks.json");
  const cmdPrefix = options.commandPrefix ?? "microharness";
  const traceFlag = options.traceFile ? ` --trace "${options.traceFile}"` : "";

  const created = !fs.existsSync(hooksPath);
  let config: CodexHooksFile = {};

  if (!created) {
    const parsed = JSON.parse(fs.readFileSync(hooksPath, "utf8").replace(/^\uFEFF/, "")) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new Error(`Existing "${hooksPath}" must contain a JSON object`);
    }
    config = parsed as CodexHooksFile;
  }

  if (!config.hooks || typeof config.hooks !== "object" || Array.isArray(config.hooks)) {
    config.hooks = {};
  }

  const desired: Array<{ event: string; rule: CodexHookRule }> = [
    {
      event: "PreToolUse",
      rule: {
        matcher: "apply_patch|Edit|Write|Read|Bash",
        hooks: [
          {
            type: "command",
            command: `${cmdPrefix} ${HOOK_SIGNATURE} pre-tool${traceFlag}`,
            statusMessage: "MicroHarness: checking path policy & local instructions...",
            timeout: 15,
          },
        ],
      },
    },
    {
      event: "PostToolUse",
      rule: {
        matcher: "apply_patch|Edit|Write|Bash",
        hooks: [
          {
            type: "command",
            command: `${cmdPrefix} ${HOOK_SIGNATURE} post-tool${traceFlag}`,
            statusMessage: "MicroHarness: verifying diff guard & fast checks...",
            timeout: 30,
          },
        ],
      },
    },
    {
      event: "Stop",
      rule: {
        hooks: [
          {
            type: "command",
            command: `${cmdPrefix} ${HOOK_SIGNATURE} stop${traceFlag}`,
            statusMessage: "MicroHarness: running full checks on changed environments...",
            timeout: 120,
          },
        ],
      },
    },
  ];

  const hooksMap: Record<string, CodexHookRule[]> = config.hooks;
  const added: string[] = [];
  const updated: string[] = [];

  for (const item of desired) {
    const rawList = hooksMap[item.event];
    const existingList: CodexHookRule[] = Array.isArray(rawList) ? rawList : [];

    const existingIdx = existingList.findIndex(
      (rule) =>
        Array.isArray(rule.hooks) &&
        rule.hooks.some(
          (h) => typeof h.command === "string" && h.command.includes(HOOK_SIGNATURE),
        ),
    );

    if (existingIdx === -1) {
      existingList.push(item.rule);
      added.push(item.event);
    } else {
      existingList[existingIdx] = item.rule;
      updated.push(item.event);
    }

    hooksMap[item.event] = existingList;
  }

  fs.mkdirSync(path.dirname(hooksPath), { recursive: true });
  fs.writeFileSync(hooksPath, `${JSON.stringify(config, null, 2)}\n`, "utf8");

  return {
    agent: "codex",
    hooksPath,
    created,
    added,
    updated,
    notes: [
      "Enable hooks in Codex (`[features] hooks = true` in config.toml) and approve project hooks via `/hooks`.",
    ],
  };
}
