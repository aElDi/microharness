import { spawnSync } from "node:child_process";
import path from "node:path";
import { getGitChangedPaths } from "./git.ts";
import { isWithinDir, matchGlob, toPosixRelPath } from "./paths.ts";
import { resolvePathContext } from "./resolve.ts";
import { appendTraceEvent } from "./state.ts";
import type { CheckProfile, DiscoveredEnvironment, DiscoveryResult } from "./types.ts";

export interface PlannedCheck {
  name: string;
  profile: CheckProfile;
  command: string;
  /** Repo-relative POSIX working directory. */
  cwd: string;
  sourceEnv: string;
  sourceManifest: string;
  /** Triggering repo-relative paths or affected env reason. */
  triggeredBy: string[];
}

export interface CheckPlan {
  repoRoot: string;
  profile: CheckProfile;
  changedPaths: string[];
  affectedEnvs: string[];
  checks: PlannedCheck[];
}

export interface CheckExecutionItem {
  check: PlannedCheck;
  status: "passed" | "failed" | "skipped";
  exitCode: number | null;
  durationMs: number;
  stdout: string;
  stderr: string;
}

export interface CheckRunResult {
  plan: CheckPlan;
  dryRun: boolean;
  passed: boolean;
  results: CheckExecutionItem[];
}

export interface RunChecksOptions {
  profile: CheckProfile;
  paths?: string[];
  changed?: boolean;
  dryRun?: boolean;
  traceFile?: string;
  sessionId?: string;
  agent?: string;
}

/**
 * Quote a path argument safely for shell interpolation.
 */
export function quoteShellArg(arg: string): string {
  if (/^[a-zA-Z0-9_./:-]+$/.test(arg)) {
    return arg;
  }
  return `"${arg.replace(/(["\\$`])/g, "\\$1")}"`;
}

/**
 * Compute path of `targetRelPath` relative to `cwdRelPath` in POSIX format.
 */
function relativeToCwd(cwdRelPath: string, targetRelPath: string): string {
  if (cwdRelPath === "") {
    return targetRelPath;
  }
  const rel = path.posix.relative(cwdRelPath, targetRelPath);
  return rel === "" ? "." : rel;
}

/**
 * Build a deterministic, deduplicated check execution plan for the given changed paths
 * and profile (`fast` | `full`), honoring `match` globs and transitively affected environments (`affects`).
 */
export function planChecks(
  discovery: DiscoveryResult,
  changedPaths: string[],
  profile: CheckProfile,
): CheckPlan {
  const normalizedPaths = Array.from(
    new Set(changedPaths.map((p) => toPosixRelPath(p)).filter((p) => p !== "")),
  ).sort();

  const envByDir = new Map<string, DiscoveredEnvironment>();
  for (const env of discovery.environments) {
    envByDir.set(env.dir, env);
  }

  // Track which matching files hit each check bucket and which environments are triggered.
  const directFilesByCheck = new Map<
    string,
    {
      name: string;
      profile: CheckProfile;
      template: string;
      cwd: string;
      sourceEnv: string;
      sourceManifest: string;
      files: Set<string>;
      reasons: Set<string>;
    }
  >();

  const affectedEnvDirs = new Set<string>();
  const affectedReasons = new Map<string, Set<string>>();

  for (const relPath of normalizedPaths) {
    const ctx = resolvePathContext(discovery, relPath, discovery.repoRoot);

    if (ctx.primaryEnv) {
      affectedEnvDirs.add(ctx.primaryEnv.dir);
    }

    for (const check of ctx.checks[profile]) {
      // Honor optional `match` glob filters so e.g. editing README.md doesn't trigger `ruff check`.
      if (
        check.match.length > 0 &&
        !check.match.some((pattern) => matchGlob(relPath, pattern))
      ) {
        continue;
      }

      const key = `${check.cwd}::${check.name}::${check.command}`;
      let bucket = directFilesByCheck.get(key);
      if (!bucket) {
        bucket = {
          name: check.name,
          profile: check.profile,
          template: check.command,
          cwd: check.cwd,
          sourceEnv: check.sourceEnv,
          sourceManifest: check.sourceManifest,
          files: new Set<string>(),
          reasons: new Set<string>(),
        };
        directFilesByCheck.set(key, bucket);
      }
      bucket.files.add(relPath);
      bucket.reasons.add(relPath);
    }

    for (const affectedDir of ctx.affects) {
      affectedEnvDirs.add(affectedDir);
      let reasons = affectedReasons.get(affectedDir);
      if (!reasons) {
        reasons = new Set<string>();
        affectedReasons.set(affectedDir, reasons);
      }
      reasons.add(`affects(${relPath})`);
    }
  }

  // Also include checks from transitively affected environments (skipping per-file `{{file}}` commands
  // because no concrete file inside the downstream environment was edited).
  for (const [affectedDir, reasons] of affectedReasons.entries()) {
    const affectedEnv = envByDir.get(affectedDir);
    if (!affectedEnv) {
      continue;
    }
    const affectedCtx = resolvePathContext(discovery, affectedDir || ".", discovery.repoRoot);
    for (const check of affectedCtx.checks[profile]) {
      if (check.command.includes("{{file}}") || check.command.includes("{{files}}")) {
        continue;
      }
      const key = `${check.cwd}::${check.name}::${check.command}`;
      let bucket = directFilesByCheck.get(key);
      if (!bucket) {
        bucket = {
          name: check.name,
          profile: check.profile,
          template: check.command,
          cwd: check.cwd,
          sourceEnv: check.sourceEnv,
          sourceManifest: check.sourceManifest,
          files: new Set<string>(),
          reasons: new Set<string>(),
        };
        directFilesByCheck.set(key, bucket);
      }
      for (const reason of reasons) {
        bucket.reasons.add(reason);
      }
    }
  }

  const planned: PlannedCheck[] = [];
  const seenExpanded = new Set<string>();

  for (const bucket of directFilesByCheck.values()) {
    const sortedFiles = Array.from(bucket.files).sort();

    if (bucket.template.includes("{{file}}")) {
      for (const file of sortedFiles) {
        if (!isWithinDir(bucket.cwd, file)) {
          continue;
        }
        const relFile = relativeToCwd(bucket.cwd, file);
        const cmd = bucket.template.replaceAll("{{file}}", quoteShellArg(relFile));
        const dedupKey = `${bucket.cwd}::${cmd}`;
        if (seenExpanded.has(dedupKey)) {
          continue;
        }
        seenExpanded.add(dedupKey);
        planned.push({
          name: bucket.name,
          profile: bucket.profile,
          command: cmd,
          cwd: bucket.cwd,
          sourceEnv: bucket.sourceEnv,
          sourceManifest: bucket.sourceManifest,
          triggeredBy: [file],
        });
      }
      continue;
    }

    if (bucket.template.includes("{{files}}")) {
      const relFiles = sortedFiles
        .filter((f) => isWithinDir(bucket.cwd, f))
        .map((f) => quoteShellArg(relativeToCwd(bucket.cwd, f)));
      if (relFiles.length === 0) {
        continue;
      }
      const cmd = bucket.template.replaceAll("{{files}}", relFiles.join(" "));
      const dedupKey = `${bucket.cwd}::${cmd}`;
      if (seenExpanded.has(dedupKey)) {
        continue;
      }
      seenExpanded.add(dedupKey);
      planned.push({
        name: bucket.name,
        profile: bucket.profile,
        command: cmd,
        cwd: bucket.cwd,
        sourceEnv: bucket.sourceEnv,
        sourceManifest: bucket.sourceManifest,
        triggeredBy: sortedFiles,
      });
      continue;
    }

    const dedupKey = `${bucket.cwd}::${bucket.template}`;
    if (seenExpanded.has(dedupKey)) {
      continue;
    }
    seenExpanded.add(dedupKey);
    planned.push({
      name: bucket.name,
      profile: bucket.profile,
      command: bucket.template,
      cwd: bucket.cwd,
      sourceEnv: bucket.sourceEnv,
      sourceManifest: bucket.sourceManifest,
      triggeredBy: Array.from(bucket.reasons).sort(),
    });
  }

  planned.sort((a, b) => {
    const cwdCmp = a.cwd.localeCompare(b.cwd);
    if (cwdCmp !== 0) return cwdCmp;
    const nameCmp = a.name.localeCompare(b.name);
    if (nameCmp !== 0) return nameCmp;
    return a.command.localeCompare(b.command);
  });

  return {
    repoRoot: discovery.repoRoot,
    profile,
    changedPaths: normalizedPaths,
    affectedEnvs: Array.from(affectedEnvDirs).sort(),
    checks: planned,
  };
}

/**
 * Resolve changed paths, plan checks, and execute them (unless `dryRun` is true).
 */
export function runChecks(
  discovery: DiscoveryResult,
  options: RunChecksOptions,
): CheckRunResult {
  const targetPaths = options.changed
    ? getGitChangedPaths(discovery.repoRoot)
    : (options.paths ?? []);

  const plan = planChecks(discovery, targetPaths, options.profile);
  const dryRun = options.dryRun ?? false;
  const results: CheckExecutionItem[] = [];

  for (const check of plan.checks) {
    if (dryRun) {
      results.push({
        check,
        status: "skipped",
        exitCode: null,
        durationMs: 0,
        stdout: "",
        stderr: "",
      });
      continue;
    }

    const absCwd = check.cwd === "" ? discovery.repoRoot : path.join(discovery.repoRoot, check.cwd);
    const start = Date.now();
    const proc = spawnSync(check.command, {
      cwd: absCwd,
      shell: true,
      encoding: "utf8",
    });
    const durationMs = Date.now() - start;
    const exitCode = proc.status ?? (proc.error ? 1 : 0);
    const stderr = proc.error
      ? `${proc.stderr ?? ""}\n${proc.error.message}`.trim()
      : (proc.stderr ?? "");

    results.push({
      check,
      status: exitCode === 0 ? "passed" : "failed",
      exitCode,
      durationMs,
      stdout: proc.stdout ?? "",
      stderr,
    });
  }

  const passed = results.every((item) => item.status !== "failed");

  if (options.traceFile) {
    const envByDir = new Map(discovery.environments.map((e) => [e.dir, e.name]));
    const affectedEnvNames = plan.affectedEnvs.map(
      (dir) => envByDir.get(dir) ?? (dir === "" ? "root" : dir),
    );
    appendTraceEvent(options.traceFile, {
      ...(options.sessionId ? { sessionId: options.sessionId } : {}),
      event: "check",
      payload: {
        ...(options.agent ? { agent: options.agent } : {}),
        profile: options.profile,
        dryRun,
        passed,
        changedPaths: plan.changedPaths,
        affectedEnvs: plan.affectedEnvs,
        affectedEnvNames,
        executed: results.map((r) => ({
          env: r.check.sourceEnv,
          name: r.check.name,
          cwd: r.check.cwd || ".",
          command: r.check.command,
          status: r.status,
          exitCode: r.exitCode,
          durationMs: r.durationMs,
        })),
      },
    });
  }

  return {
    plan,
    dryRun,
    passed,
    results,
  };
}

export function formatCheckReport(run: CheckRunResult): string {
  const lines: string[] = [];
  lines.push(
    `Profile: ${run.plan.profile}${run.dryRun ? " (dry-run)" : ""} | Changed files: ${run.plan.changedPaths.length} | Checks: ${run.plan.checks.length}`,
  );

  if (run.plan.checks.length === 0) {
    lines.push("No checks matched.");
    return lines.join("\n");
  }

  lines.push("");
  for (const item of run.results) {
    const tag =
      item.status === "passed"
        ? "PASS"
        : item.status === "failed"
          ? "FAIL"
          : "PLAN";
    const timing = item.status === "skipped" ? "" : ` (${item.durationMs}ms)`;
    lines.push(
      `[${tag}] ${item.check.sourceEnv}:${item.check.name}  (cwd: ${item.check.cwd || "."})${timing}`,
    );
    lines.push(`       $ ${item.check.command}`);
    if (item.status === "failed") {
      const details = [item.stdout.trim(), item.stderr.trim()].filter(Boolean).join("\n");
      if (details) {
        for (const line of details.split(/\r?\n/).slice(0, 20)) {
          lines.push(`       | ${line}`);
        }
      }
    }
  }

  lines.push("");
  lines.push(run.dryRun ? "Dry-run complete." : run.passed ? "All checks passed." : "Some checks failed.");
  return lines.join("\n");
}
