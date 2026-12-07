import fs from "node:fs";
import path from "node:path";
import { formatCheckReport, runChecks } from "../check.ts";
import { discoverEnvironments } from "../discover.ts";
import { formatGuardReport, guardDiff, guardPaths } from "../guard.ts";
import { resolvePathContext } from "../resolve.ts";
import { appendTraceEvent, loadSessionState, saveSessionState } from "../state.ts";

export type SupportedAgent = "opencode" | "codex" | "grok";
export type HookStage = "pre-tool" | "post-tool" | "stop";

export interface AgentHookInput {
  session_id?: string;
  sessionId?: string;
  tool_name?: string;
  tool?: string;
  tool_input?: Record<string, unknown>;
  args?: Record<string, unknown>;
  cwd?: string;
}

export interface AgentHookResult {
  exitCode: number;
  stdout?: string;
  stderr?: string;
}

export interface HandleAgentHookOptions {
  agent: SupportedAgent;
  repoRoot: string;
  traceFile?: string;
}

const WRITE_TOOL_NAMES = new Set([
  "edit",
  "write",
  "multiedit",
  "notebookedit",
  "patch",
  "apply_patch",
  "create_file",
  "replace_file",
  "str_replace_editor",
  "write_file",
  "edit_file",
]);

/**
 * Extract one or more target file paths from tool input across OpenCode, Codex, and Grok.
 * Supports single path keys (`file_path`, `filePath`, `path`, `notebook_path`), arrays (`paths`),
 * and Codex `apply_patch` headers (`*** Update/Add/Delete File:` / `*** Move to:`).
 */
export function extractTargetPaths(toolInput: Record<string, unknown> | undefined): string[] {
  if (!toolInput) {
    return [];
  }

  const found = new Set<string>();

  for (const key of ["file_path", "filePath", "path", "target_file", "notebook_path"]) {
    const val = toolInput[key];
    if (typeof val === "string" && val.trim() !== "") {
      found.add(val.trim());
    }
  }

  if (Array.isArray(toolInput.paths)) {
    for (const item of toolInput.paths) {
      if (typeof item === "string" && item.trim() !== "") {
        found.add(item.trim());
      }
    }
  }

  // Parse Codex / OpenCode `apply_patch` payloads (Codex v0.172+ sends patch text in `tool_input.command`)
  for (const patchKey of ["command", "patch", "input", "patchText", "diff"]) {
    const rawPatch = toolInput[patchKey];
    if (typeof rawPatch !== "string" || !rawPatch.includes("***")) {
      continue;
    }
    const regex = /^\*\*\*\s+(?:Update File|Add File|Delete File|Move to):\s*(.+)$/gm;
    let match: RegExpExecArray | null;
    while ((match = regex.exec(rawPatch)) !== null) {
      const candidate = match[1]?.trim();
      if (candidate) {
        found.add(candidate);
      }
    }
  }

  return Array.from(found);
}

export function isWriteTool(toolName: string): boolean {
  const normalized = toolName.trim().toLowerCase();
  return WRITE_TOOL_NAMES.has(normalized);
}

function formatDenyResult(
  agent: SupportedAgent,
  stage: HookStage,
  reason: string,
): AgentHookResult {
  // OpenCode's native JS plugin invokes `microharness hook opencode ...` via `spawnSync`
  // and checks `res.status === 2` + `res.stderr` directly.
  if (agent === "opencode") {
    return { exitCode: 2, stderr: reason };
  }

  // Codex CLI and Grok CLI parse structured JSON on stdout when exiting with code 0.
  // Using exit code 0 + JSON avoids Windows PowerShell mangling exit code 2 into exit code 1.
  if (stage === "pre-tool") {
    return {
      exitCode: 0,
      stdout: JSON.stringify({
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: reason,
        },
      }),
    };
  }

  return {
    exitCode: 0,
    stdout: JSON.stringify({
      decision: "block",
      reason,
    }),
  };
}

/**
 * Agent-agnostic hook execution engine shared by OpenCode, Codex, and Grok adapters.
 */
export function handleAgentHook(
  stage: HookStage,
  payload: AgentHookInput,
  options: HandleAgentHookOptions,
): AgentHookResult {
  const discovery = discoverEnvironments(options.repoRoot);
  if (discovery.errors.length > 0) {
    return {
      exitCode: 1,
      stderr: `MicroHarness manifest validation failed in ${discovery.errors.map((e) => e.manifestRelPath).join(", ")}`,
    };
  }

  const sessionId =
    payload.session_id ||
    payload.sessionId ||
    process.env.CODEX_SESSION_ID ||
    process.env.GROK_SESSION_ID ||
    process.env.OPENCODE_SESSION_ID ||
    "default";

  const baseDir = payload.cwd ? path.resolve(payload.cwd) : discovery.repoRoot;
  const toolName = payload.tool_name || payload.tool || "";
  const toolInput = payload.tool_input ?? payload.args;
  const rawTargets = extractTargetPaths(toolInput);

  if (stage === "pre-tool") {
    if (rawTargets.length === 0) {
      return { exitCode: 0 };
    }

    const inRepoContexts = [];
    for (const rawTarget of rawTargets) {
      try {
        inRepoContexts.push(resolvePathContext(discovery, rawTarget, baseDir));
      } catch {
        // Ignore paths outside repository root
      }
    }

    if (inRepoContexts.length === 0) {
      return { exitCode: 0 };
    }

    // 1. Block writes to denied paths deterministically before modification.
    if (isWriteTool(toolName)) {
      const relTargets = inRepoContexts.map((c) => c.targetPath);
      const guard = guardPaths(discovery, relTargets);
      if (options.traceFile) {
        appendTraceEvent(options.traceFile, {
          sessionId,
          event: "guard",
          payload: {
            agent: options.agent,
            stage: "pre-tool",
            tool: toolName,
            targets: relTargets,
            allowed: guard.allowed,
            violations: guard.violations.map((v) => v.targetPath),
          },
        });
      }
      if (!guard.allowed) {
        return formatDenyResult(
          options.agent,
          "pre-tool",
          `[MicroHarness] ${formatGuardReport(guard)}`,
        );
      }
    }

    // 2. Inject local instruction files (`AGENTS.md`) once per session.
    const state = loadSessionState(discovery.repoRoot, sessionId);
    const already = new Set(state.alreadyInjected);
    const newlyInjected: Array<{ path: string; env: string; content: string }> = [];

    for (const ctx of inRepoContexts) {
      for (const instr of ctx.instructions) {
        if (!instr.exists || already.has(instr.path)) {
          continue;
        }
        const absInstr = path.join(discovery.repoRoot, instr.path);
        const content = fs.readFileSync(absInstr, "utf8").trim();
        if (content) {
          newlyInjected.push({ path: instr.path, env: instr.sourceEnv, content });
          already.add(instr.path);
        }
      }
    }

    if (newlyInjected.length > 0) {
      state.alreadyInjected = Array.from(already);
      saveSessionState(state);

      if (options.traceFile) {
        appendTraceEvent(options.traceFile, {
          sessionId,
          event: "explain",
          payload: {
            agent: options.agent,
            stage: "pre-tool",
            targets: inRepoContexts.map((c) => c.targetPath),
            injectedInstructions: newlyInjected.map((i) => i.path),
          },
        });
      }

      const additionalContext = newlyInjected
        .map(
          (item) =>
            `[MicroHarness instructions for "${item.env}" (${item.path})]\n${item.content}`,
        )
        .join("\n\n---\n\n");

      return {
        exitCode: 0,
        stdout: JSON.stringify({
          additionalContext,
          hookSpecificOutput: {
            hookEventName: "PreToolUse",
            additionalContext,
          },
        }),
      };
    }

    return { exitCode: 0 };
  }

  if (stage === "post-tool") {
    // 1. Post-hoc diff guard catches accidental edits made via shell/bash tools.
    let diffGuard;
    try {
      diffGuard = guardDiff(discovery);
    } catch {
      diffGuard = null;
    }

    if (diffGuard && !diffGuard.allowed) {
      if (options.traceFile) {
        appendTraceEvent(options.traceFile, {
          sessionId,
          event: "guard",
          payload: {
            agent: options.agent,
            stage: "post-tool",
            tool: toolName || "unknown",
            allowed: false,
            violations: diffGuard.violations.map((v) => v.targetPath),
          },
        });
      }
      return formatDenyResult(
        options.agent,
        "post-tool",
        `[MicroHarness post-diff guard] ${formatGuardReport(diffGuard)}`,
      );
    }

    // 2. Run fast checks for edited files if a write tool was used.
    if (rawTargets.length > 0 && isWriteTool(toolName)) {
      const relTargets: string[] = [];
      for (const rawTarget of rawTargets) {
        try {
          relTargets.push(resolvePathContext(discovery, rawTarget, baseDir).targetPath);
        } catch {
          // Ignore out-of-repo paths
        }
      }

      if (relTargets.length > 0) {
        const run = runChecks(discovery, {
          profile: "fast",
          paths: relTargets,
          agent: options.agent,
          ...(options.traceFile ? { traceFile: options.traceFile } : {}),
          sessionId,
        });

        if (!run.passed) {
          return formatDenyResult(
            options.agent,
            "post-tool",
            `[MicroHarness fast check failed]\n${formatCheckReport(run)}`,
          );
        }
      }
    }

    return { exitCode: 0 };
  }

  // `stop` stage: enforce post-diff guard + full checks on changed files.
  let diffGuard;
  try {
    diffGuard = guardDiff(discovery);
  } catch {
    diffGuard = null;
  }

  if (diffGuard && !diffGuard.allowed) {
    if (options.traceFile) {
      appendTraceEvent(options.traceFile, {
        sessionId,
        event: "guard",
        payload: {
          agent: options.agent,
          stage: "stop",
          tool: toolName || "stop",
          allowed: false,
          violations: diffGuard.violations.map((v) => v.targetPath),
        },
      });
    }
    return formatDenyResult(
      options.agent,
      "stop",
      `[MicroHarness stop guard] ${formatGuardReport(diffGuard)}`,
    );
  }

  let run;
  try {
    run = runChecks(discovery, {
      profile: "full",
      changed: true,
      agent: options.agent,
      ...(options.traceFile ? { traceFile: options.traceFile } : {}),
      sessionId,
    });
  } catch {
    return { exitCode: 0 };
  }

  if (!run.passed) {
    return formatDenyResult(
      options.agent,
      "stop",
      `[MicroHarness full checks failed]\n${formatCheckReport(run)}`,
    );
  }

  return { exitCode: 0 };
}
