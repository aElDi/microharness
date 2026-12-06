#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { initCodexAdapter } from "./adapters/codex.ts";
import { initGrokAdapter } from "./adapters/grok.ts";
import {
  handleAgentHook,
  type AgentHookInput,
  type HookStage,
  type SupportedAgent,
} from "./adapters/hook-engine.ts";
import { initOpenCodeAdapter } from "./adapters/opencode.ts";
import { formatCheckReport, runChecks } from "./check.ts";
import { discoverEnvironments } from "./discover.ts";
import { formatDiscoveryReport, formatExplainReport } from "./explain.ts";
import { findRepoRoot } from "./git.ts";
import { formatGuardReport, guardDiff, guardPath } from "./guard.ts";
import { toRepoRelPath } from "./paths.ts";
import { resolvePathContext } from "./resolve.ts";
import { formatScaffoldReport, scaffoldEnvironments } from "./scaffold.ts";
import { appendTraceEvent } from "./state.ts";
import { formatTraceReport, readTraceFile, summarizeTrace } from "./trace.ts";
import type { CheckProfile } from "./types.ts";

const SUPPORTED_AGENTS = new Set<SupportedAgent>(["opencode", "codex", "grok"]);
const DEFAULT_TRACE_FILENAME = ".microharness-trace.jsonl";

const HELP_TEXT = `microharness — deterministic path-scoped environments for AI coding agents

Usage:
  microharness discover [--root <dir>] [--json]
  microharness explain <path> [--root <dir>] [--json]
  microharness guard <path> [--root <dir>] [--trace <file>] [--json]
  microharness guard --diff [--root <dir>] [--trace <file>] [--json]
  microharness check --changed [--profile <fast|full>] [--dry-run] [--trace <file>] [--json]
  microharness check <path...> [--profile <fast|full>] [--dry-run] [--trace <file>] [--json]
  microharness trace [<file>] [--root <dir>] [--session <id>] [--json]
  microharness scaffold [--dry-run] [--force] [--root <dir>] [--json]
  microharness init --agent <opencode|codex|grok> [--cmd <prefix>] [--trace <file>] [--root <dir>]
  microharness hook <opencode|codex|grok> <pre-tool|post-tool|stop> [--trace <file>] [--root <dir>]

Options:
  --root <dir>       Repository root (defaults to Git top-level or current working directory)
  --profile <name>   Check profile: "fast" or "full" (default: "full")
  --changed          (check) Resolve changed/untracked/renamed paths from git status
  --dry-run          (check/scaffold) Print planned actions without executing or writing
  --force            (scaffold) Overwrite existing .microharness.json manifests
  --diff             (guard) Validate all changed/untracked/renamed paths from git status
  --agent <name>     (init) Target coding agent: "opencode", "codex", or "grok"
  --cmd <prefix>     (init) CLI invocation prefix for generated hooks/plugins (default: "microharness")
  --trace <file>     Append structured JSONL trace events to <file>
  --session <id>     Explicit session ID for state/trace correlation or trace filtering
  --json             Emit machine-readable JSON output
  -h, --help         Show this help message
`;

export function runCli(argv: string[], cwd = process.cwd(), stdinText?: string): number {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        root: { type: "string" },
        profile: { type: "string", default: "full" },
        changed: { type: "boolean", default: false },
        "dry-run": { type: "boolean", default: false },
        force: { type: "boolean", default: false },
        diff: { type: "boolean", default: false },
        agent: { type: "string" },
        cmd: { type: "string" },
        trace: { type: "string" },
        session: { type: "string" },
        json: { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
    });
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    console.error('Run "microharness --help" for usage.');
    return 1;
  }

  const [command, ...rest] = parsed.positionals;

  if (parsed.values.help || !command) {
    console.log(HELP_TEXT);
    return 0;
  }

  const repoRoot = parsed.values.root ? path.resolve(cwd, parsed.values.root) : findRepoRoot(cwd);
  const explicitRoot = parsed.values.root !== undefined;
  const traceFile = parsed.values.trace
    ? path.resolve(repoRoot, parsed.values.trace)
    : undefined;

  const resolveBaseDir = (target: string): string => {
    if (!explicitRoot || path.isAbsolute(target)) {
      return cwd;
    }
    const relFromRoot = path.relative(repoRoot, path.resolve(cwd, target));
    const escapesRoot =
      relFromRoot.startsWith("..") &&
      (relFromRoot === ".." || relFromRoot.startsWith(`..${path.sep}`));
    return escapesRoot ? repoRoot : cwd;
  };

  switch (command) {
    case "discover": {
      const discovery = discoverEnvironments(repoRoot);
      if (parsed.values.json) {
        console.log(JSON.stringify(discovery, null, 2));
      } else {
        console.log(formatDiscoveryReport(discovery));
      }
      return discovery.errors.length > 0 ? 1 : 0;
    }

    case "explain": {
      const target = rest[0];
      if (!target) {
        console.error("Missing <path>. Usage: microharness explain <path>");
        return 1;
      }
      const discovery = discoverEnvironments(repoRoot);
      if (discovery.errors.length > 0) {
        console.error(formatDiscoveryReport(discovery));
        return 1;
      }
      const ctx = resolvePathContext(discovery, target, resolveBaseDir(target));
      if (parsed.values.json) {
        console.log(JSON.stringify(ctx, null, 2));
      } else {
        console.log(formatExplainReport(ctx));
      }
      return 0;
    }

    case "guard": {
      const discovery = discoverEnvironments(repoRoot);
      if (discovery.errors.length > 0) {
        console.error(formatDiscoveryReport(discovery));
        return 1;
      }

      let result;
      if (parsed.values.diff) {
        result = guardDiff(discovery);
      } else {
        const target = rest[0];
        if (!target) {
          console.error("Missing <path> or --diff. Usage: microharness guard <path> | --diff");
          return 1;
        }
        result = guardPath(discovery, target, resolveBaseDir(target));
      }

      if (traceFile) {
        appendTraceEvent(traceFile, {
          ...(parsed.values.session ? { sessionId: parsed.values.session } : {}),
          event: "guard",
          payload: {
            stage: parsed.values.diff ? "diff" : "cli",
            targets: result.checkedPaths,
            allowed: result.allowed,
            violations: result.violations.map((v) => v.targetPath),
          },
        });
      }

      if (parsed.values.json) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        const out = formatGuardReport(result);
        if (result.allowed) {
          console.log(out);
        } else {
          console.error(out);
        }
      }
      return result.allowed ? 0 : 2;
    }

    case "check": {
      const profileRaw = parsed.values.profile;
      if (profileRaw !== "fast" && profileRaw !== "full") {
        console.error(`Invalid --profile "${profileRaw}". Allowed values: "fast", "full".`);
        return 1;
      }
      const profile: CheckProfile = profileRaw;

      if (!parsed.values.changed && rest.length === 0) {
        console.error(
          "Provide --changed or one or more file paths. Usage: microharness check --changed --profile full",
        );
        return 1;
      }

      const discovery = discoverEnvironments(repoRoot);
      if (discovery.errors.length > 0) {
        console.error(formatDiscoveryReport(discovery));
        return 1;
      }

      const explicitPaths = rest.map((p) => toRepoRelPath(discovery.repoRoot, p, resolveBaseDir(p)));
      const run = runChecks(discovery, {
        profile,
        changed: parsed.values.changed,
        paths: explicitPaths,
        dryRun: parsed.values["dry-run"],
        ...(traceFile ? { traceFile } : {}),
        ...(parsed.values.session ? { sessionId: parsed.values.session } : {}),
      });

      if (parsed.values.json) {
        console.log(JSON.stringify(run, null, 2));
      } else {
        console.log(formatCheckReport(run));
      }
      return run.passed ? 0 : 1;
    }

    case "trace": {
      const targetTrace = rest[0]
        ? path.resolve(resolveBaseDir(rest[0]), rest[0])
        : traceFile ?? path.join(repoRoot, DEFAULT_TRACE_FILENAME);

      const parsedTrace = readTraceFile(
        targetTrace,
        parsed.values.session ? { sessionId: parsed.values.session } : {},
      );
      const summary = summarizeTrace(parsedTrace);

      if (parsed.values.json) {
        console.log(JSON.stringify(summary, null, 2));
      } else if (!summary.exists) {
        console.error(formatTraceReport(summary));
      } else {
        console.log(formatTraceReport(summary));
      }
      return summary.exists ? 0 : 1;
    }

    case "scaffold": {
      const result = scaffoldEnvironments(repoRoot, {
        dryRun: parsed.values["dry-run"],
        force: parsed.values.force,
      });

      if (parsed.values.json) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        console.log(formatScaffoldReport(result));
      }
      return 0;
    }

    case "init": {
      const agent = parsed.values.agent as SupportedAgent | undefined;
      if (!agent || !SUPPORTED_AGENTS.has(agent)) {
        console.error(
          `Unsupported or missing --agent "${agent ?? ""}". Supported: "opencode", "codex", "grok".`,
        );
        return 1;
      }

      const initOpts = {
        ...(parsed.values.cmd ? { commandPrefix: parsed.values.cmd } : {}),
        ...(parsed.values.trace ? { traceFile: parsed.values.trace } : {}),
      };

      if (agent === "opencode") {
        const res = initOpenCodeAdapter(repoRoot, initOpts);
        if (parsed.values.json) {
          console.log(JSON.stringify(res, null, 2));
        } else {
          console.log(`${res.created ? "Created" : "Updated"} OpenCode plugin: ${res.pluginPath}`);
          for (const note of res.notes) console.log(`  Note: ${note}`);
        }
        return 0;
      }

      if (agent === "codex") {
        const res = initCodexAdapter(repoRoot, initOpts);
        if (parsed.values.json) {
          console.log(JSON.stringify(res, null, 2));
        } else {
          console.log(`${res.created ? "Created" : "Updated"} Codex hooks: ${res.hooksPath}`);
          if (res.added.length > 0) console.log(`  Added hooks:   ${res.added.join(", ")}`);
          if (res.updated.length > 0) console.log(`  Updated hooks: ${res.updated.join(", ")}`);
          for (const note of res.notes) console.log(`  Note: ${note}`);
        }
        return 0;
      }

      const res = initGrokAdapter(repoRoot, initOpts);
      if (parsed.values.json) {
        console.log(JSON.stringify(res, null, 2));
      } else {
        console.log(`${res.created ? "Created" : "Updated"} Grok hooks: ${res.hooksPath}`);
        console.log(`  Events: ${res.events.join(", ")}`);
        for (const note of res.notes) console.log(`  Note: ${note}`);
      }
      return 0;
    }

    case "hook": {
      const [adapterRaw, stage] = rest;
      if (!adapterRaw || !SUPPORTED_AGENTS.has(adapterRaw as SupportedAgent)) {
        console.error(
          `Unsupported hook adapter "${adapterRaw ?? ""}". Supported: "opencode", "codex", "grok".`,
        );
        return 1;
      }
      if (stage !== "pre-tool" && stage !== "post-tool" && stage !== "stop") {
        console.error(
          `Invalid hook stage "${stage ?? ""}". Allowed: "pre-tool", "post-tool", "stop".`,
        );
        return 1;
      }

      const rawInput = stdinText !== undefined ? stdinText : readStdinSync();
      const cleanedInput = rawInput.replace(/^\uFEFF/, "");
      let payload: AgentHookInput = {};
      if (cleanedInput.trim() !== "") {
        try {
          payload = JSON.parse(cleanedInput) as AgentHookInput;
        } catch (err) {
          console.error(
            `Failed to parse hook JSON payload from stdin: ${err instanceof Error ? err.message : String(err)}`,
          );
          return 1;
        }
      }

      const res = handleAgentHook(stage as HookStage, payload, {
        agent: adapterRaw as SupportedAgent,
        repoRoot,
        ...(traceFile ? { traceFile } : {}),
      });

      if (res.stdout) {
        console.log(res.stdout);
      }
      if (res.stderr) {
        console.error(res.stderr);
      }
      return res.exitCode;
    }

    default: {
      console.error(`Unknown command "${command}". Run "microharness --help" for usage.`);
      return 1;
    }
  }
}

function readStdinSync(): string {
  if (process.stdin.isTTY) {
    return "";
  }
  try {
    return fs.readFileSync(0, "utf8");
  } catch {
    return "";
  }
}

const isDirectRun = (() => {
  const invoked = process.argv[1];
  if (!invoked) {
    return false;
  }
  try {
    return fs.realpathSync(invoked) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return invoked.endsWith("cli.ts") || invoked.endsWith("cli.js");
  }
})();

if (isDirectRun) {
  process.exitCode = runCli(process.argv.slice(2));
}
