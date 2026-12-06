import fs from "node:fs";
import type { TraceEvent } from "./types.ts";

export interface ParsedTrace {
  traceFilePath: string;
  exists: boolean;
  events: TraceEvent[];
  malformedLines: number;
}

export interface TraceGuardViolation {
  timestamp: string;
  sessionId?: string;
  agent?: string;
  stage?: string;
  tool?: string;
  targets: string[];
}

export interface TraceExecutedCheck {
  env: string;
  name: string;
  cwd: string;
  command: string;
  status: string;
  exitCode: number | null;
  durationMs: number;
}

export interface TraceCheckRunSummary {
  timestamp: string;
  sessionId?: string;
  profile: string;
  dryRun: boolean;
  passed: boolean;
  changedPaths: string[];
  totalDurationMs: number;
  executed: TraceExecutedCheck[];
}

export interface TraceSummary {
  traceFilePath: string;
  exists: boolean;
  totalEvents: number;
  malformedLines: number;
  sessions: string[];
  agents: string[];
  firstTimestamp: string | null;
  lastTimestamp: string | null;
  environments: string[];
  injectedInstructions: string[];
  guards: {
    total: number;
    allowed: number;
    blocked: number;
    violations: TraceGuardViolation[];
  };
  checks: {
    totalRuns: number;
    passedRuns: number;
    failedRuns: number;
    dryRunCount: number;
    runs: TraceCheckRunSummary[];
  };
}

export interface ReadTraceOptions {
  sessionId?: string;
}

/**
 * Read and parse a JSONL trace log, optionally filtered by `sessionId`.
 */
export function readTraceFile(
  traceFilePath: string,
  options: ReadTraceOptions = {},
): ParsedTrace {
  if (!fs.existsSync(traceFilePath)) {
    return {
      traceFilePath,
      exists: false,
      events: [],
      malformedLines: 0,
    };
  }

  const content = fs.readFileSync(traceFilePath, "utf8");
  const lines = content.split(/\r?\n/);
  const events: TraceEvent[] = [];
  let malformedLines = 0;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) {
      continue;
    }
    try {
      const parsed = JSON.parse(trimmed) as Partial<TraceEvent>;
      if (
        typeof parsed.timestamp !== "string" ||
        typeof parsed.event !== "string" ||
        typeof parsed.payload !== "object" ||
        parsed.payload === null
      ) {
        malformedLines++;
        continue;
      }
      if (options.sessionId && parsed.sessionId !== options.sessionId) {
        continue;
      }
      events.push(parsed as TraceEvent);
    } catch {
      malformedLines++;
    }
  }

  return {
    traceFilePath,
    exists: true,
    events,
    malformedLines,
  };
}

/**
 * Aggregate parsed trace events into an actionable session summary.
 */
export function summarizeTrace(parsed: ParsedTrace): TraceSummary {
  const sessions = new Set<string>();
  const agents = new Set<string>();
  const environments = new Set<string>();
  const injectedInstructions = new Set<string>();

  let firstTimestamp: string | null = null;
  let lastTimestamp: string | null = null;

  let guardTotal = 0;
  let guardAllowed = 0;
  let guardBlocked = 0;
  const guardViolations: TraceGuardViolation[] = [];

  let passedRuns = 0;
  let failedRuns = 0;
  let dryRunCount = 0;
  const checkRuns: TraceCheckRunSummary[] = [];

  for (const ev of parsed.events) {
    if (firstTimestamp === null || ev.timestamp < firstTimestamp) {
      firstTimestamp = ev.timestamp;
    }
    if (lastTimestamp === null || ev.timestamp > lastTimestamp) {
      lastTimestamp = ev.timestamp;
    }
    if (ev.sessionId) {
      sessions.add(ev.sessionId);
    }

    const payload = ev.payload;
    if (typeof payload.agent === "string" && payload.agent !== "") {
      agents.add(payload.agent);
    }

    if (ev.event === "explain") {
      if (Array.isArray(payload.injectedInstructions)) {
        for (const instr of payload.injectedInstructions) {
          if (typeof instr === "string") {
            injectedInstructions.add(instr);
          }
        }
      }
    } else if (ev.event === "guard") {
      guardTotal++;
      const allowed = payload.allowed === true;
      if (allowed) {
        guardAllowed++;
      } else {
        guardBlocked++;
        const targets: string[] = [];
        if (Array.isArray(payload.violations)) {
          for (const v of payload.violations) {
            if (typeof v === "string") targets.push(v);
          }
        }
        if (targets.length === 0 && Array.isArray(payload.targets)) {
          for (const t of payload.targets) {
            if (typeof t === "string") targets.push(t);
          }
        }
        if (targets.length === 0 && typeof payload.targetPath === "string") {
          targets.push(payload.targetPath);
        }

        const violation: TraceGuardViolation = {
          timestamp: ev.timestamp,
          targets,
        };
        if (ev.sessionId) violation.sessionId = ev.sessionId;
        if (typeof payload.agent === "string") violation.agent = payload.agent;
        if (typeof payload.stage === "string") violation.stage = payload.stage;
        if (typeof payload.tool === "string") violation.tool = payload.tool;
        guardViolations.push(violation);
      }
    } else if (ev.event === "check") {
      const profile = typeof payload.profile === "string" ? payload.profile : "full";
      const dryRun = payload.dryRun === true;
      const passed = payload.passed === true;

      if (dryRun) {
        dryRunCount++;
      } else if (passed) {
        passedRuns++;
      } else {
        failedRuns++;
      }

      if (Array.isArray(payload.affectedEnvNames)) {
        for (const name of payload.affectedEnvNames) {
          if (typeof name === "string" && name !== "") {
            environments.add(name);
          }
        }
      } else if (
        Array.isArray(payload.affectedEnvs) &&
        (!Array.isArray(payload.executed) || payload.executed.length === 0)
      ) {
        for (const dir of payload.affectedEnvs) {
          if (typeof dir === "string") {
            environments.add(dir === "" ? "." : dir);
          }
        }
      }

      const changedPaths = Array.isArray(payload.changedPaths)
        ? payload.changedPaths.filter((p): p is string => typeof p === "string")
        : [];

      const executed: TraceExecutedCheck[] = [];
      let totalDurationMs = 0;

      if (Array.isArray(payload.executed)) {
        for (const item of payload.executed) {
          if (typeof item !== "object" || item === null) continue;
          const rec = item as Record<string, unknown>;
          const env = typeof rec.env === "string" ? rec.env : "unknown";
          const name = typeof rec.name === "string" ? rec.name : "check";
          const cwd = typeof rec.cwd === "string" ? rec.cwd : ".";
          const command = typeof rec.command === "string" ? rec.command : "";
          const status = typeof rec.status === "string" ? rec.status : "unknown";
          const exitCode = typeof rec.exitCode === "number" ? rec.exitCode : null;
          const durationMs = typeof rec.durationMs === "number" ? rec.durationMs : 0;

          environments.add(env);
          totalDurationMs += durationMs;
          executed.push({ env, name, cwd, command, status, exitCode, durationMs });
        }
      }

      const runSummary: TraceCheckRunSummary = {
        timestamp: ev.timestamp,
        profile,
        dryRun,
        passed,
        changedPaths,
        totalDurationMs,
        executed,
      };
      if (ev.sessionId) {
        runSummary.sessionId = ev.sessionId;
      }
      checkRuns.push(runSummary);
    }
  }

  return {
    traceFilePath: parsed.traceFilePath,
    exists: parsed.exists,
    totalEvents: parsed.events.length,
    malformedLines: parsed.malformedLines,
    sessions: Array.from(sessions).sort(),
    agents: Array.from(agents).sort(),
    firstTimestamp,
    lastTimestamp,
    environments: Array.from(environments).sort(),
    injectedInstructions: Array.from(injectedInstructions).sort(),
    guards: {
      total: guardTotal,
      allowed: guardAllowed,
      blocked: guardBlocked,
      violations: guardViolations,
    },
    checks: {
      totalRuns: checkRuns.length,
      passedRuns,
      failedRuns,
      dryRunCount,
      runs: checkRuns,
    },
  };
}

export function formatTraceReport(summary: TraceSummary): string {
  if (!summary.exists) {
    return `Trace file not found: ${summary.traceFilePath}`;
  }

  const lines: string[] = [];
  lines.push(`Trace: ${summary.traceFilePath}`);
  lines.push(
    `Events: ${summary.totalEvents} | Sessions: ${summary.sessions.length}${summary.sessions.length > 0 ? ` (${summary.sessions.join(", ")})` : ""} | Agents: ${summary.agents.length > 0 ? summary.agents.join(", ") : "(none)"}`,
  );
  if (summary.firstTimestamp && summary.lastTimestamp) {
    lines.push(`Time range: ${summary.firstTimestamp} -> ${summary.lastTimestamp}`);
  }
  if (summary.malformedLines > 0) {
    lines.push(`Warning: skipped ${summary.malformedLines} malformed JSONL line(s)`);
  }

  lines.push("");
  lines.push(`Environments observed (${summary.environments.length}):`);
  if (summary.environments.length === 0) {
    lines.push("  (none)");
  } else {
    for (const env of summary.environments) {
      lines.push(`  - ${env}`);
    }
  }

  lines.push("");
  lines.push(`Instructions injected (${summary.injectedInstructions.length}):`);
  if (summary.injectedInstructions.length === 0) {
    lines.push("  (none)");
  } else {
    for (const instr of summary.injectedInstructions) {
      lines.push(`  - ${instr}`);
    }
  }

  lines.push("");
  lines.push(
    `Guard checks: ${summary.guards.total} total (${summary.guards.allowed} allowed, ${summary.guards.blocked} blocked)`,
  );
  if (summary.guards.violations.length > 0) {
    lines.push("  Blocked events:");
    for (const v of summary.guards.violations) {
      const prefix = [v.stage, v.tool, v.agent].filter(Boolean).join(" / ");
      lines.push(`    - [${prefix || "guard"}] ${v.targets.join(", ")} (${v.timestamp})`);
    }
  }

  lines.push("");
  lines.push(
    `Check runs: ${summary.checks.totalRuns} total (${summary.checks.passedRuns} passed, ${summary.checks.failedRuns} failed, ${summary.checks.dryRunCount} dry-run)`,
  );
  summary.checks.runs.forEach((run, idx) => {
    const tag = run.dryRun ? "PLAN" : run.passed ? "PASS" : "FAIL";
    lines.push(
      `  ${idx + 1}. [${tag}] profile=${run.profile} (${run.totalDurationMs}ms) | files: ${run.changedPaths.length}`,
    );
    for (const item of run.executed) {
      lines.push(
        `       - ${item.env}:${item.name} [${item.status}, ${item.durationMs}ms] $ ${item.command}`,
      );
    }
  });

  return lines.join("\n");
}
