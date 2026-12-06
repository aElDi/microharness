import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { runCli } from "../src/cli.ts";
import { appendTraceEvent } from "../src/state.ts";
import { formatTraceReport, readTraceFile, summarizeTrace } from "../src/trace.ts";

function makeTempRepo(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "mh-trace-"));
}

describe("trace reader & formatter", () => {
  const tempDirs: string[] = [];

  after(() => {
    for (const dir of tempDirs) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("summarizes sessions, injected instructions, guard blocks, and check runs", () => {
    const repo = makeTempRepo();
    tempDirs.push(repo);
    const traceFile = path.join(repo, ".microharness-trace.jsonl");

    appendTraceEvent(traceFile, {
      sessionId: "s1",
      event: "explain",
      payload: {
        agent: "opencode",
        stage: "pre-tool",
        injectedInstructions: ["AGENTS.md", "services/api/AGENTS.md"],
      },
    });
    appendTraceEvent(traceFile, {
      sessionId: "s1",
      event: "guard",
      payload: {
        agent: "opencode",
        stage: "pre-tool",
        tool: "edit",
        targets: ["services/api/src/user.py", "services/api/migrations/applied/001.sql"],
        allowed: false,
        violations: ["services/api/migrations/applied/001.sql"],
      },
    });
    appendTraceEvent(traceFile, {
      sessionId: "s1",
      event: "check",
      payload: {
        profile: "fast",
        dryRun: false,
        passed: true,
        changedPaths: ["services/api/src/auth.py"],
        affectedEnvs: ["services/api"],
        executed: [
          {
            env: "api-service",
            name: "lint",
            cwd: "services/api",
            command: "ruff check src/auth.py",
            status: "passed",
            exitCode: 0,
            durationMs: 42,
          },
        ],
      },
    });
    appendTraceEvent(traceFile, {
      sessionId: "s2",
      event: "guard",
      payload: {
        agent: "codex",
        stage: "pre-tool",
        tool: "apply_patch",
        targets: ["apps/web/src/App.tsx"],
        allowed: true,
        violations: 0,
      },
    });
    // Include one malformed line to ensure graceful skipping
    fs.appendFileSync(traceFile, "{broken json line\n", "utf8");

    const allParsed = readTraceFile(traceFile);
    assert.equal(allParsed.exists, true);
    assert.equal(allParsed.malformedLines, 1);

    const allSummary = summarizeTrace(allParsed);
    assert.equal(allSummary.totalEvents, 4);
    assert.deepEqual(allSummary.sessions, ["s1", "s2"]);
    assert.deepEqual(allSummary.agents, ["codex", "opencode"]);
    assert.deepEqual(allSummary.injectedInstructions, [
      "AGENTS.md",
      "services/api/AGENTS.md",
    ]);
    assert.equal(allSummary.guards.total, 2);
    assert.equal(allSummary.guards.allowed, 1);
    assert.equal(allSummary.guards.blocked, 1);
    assert.deepEqual(allSummary.guards.violations[0]?.targets, [
      "services/api/migrations/applied/001.sql",
    ]);
    assert.equal(allSummary.checks.totalRuns, 1);
    assert.equal(allSummary.checks.passedRuns, 1);

    const report = formatTraceReport(allSummary);
    assert.match(report, /Events: 4 \| Sessions: 2/);
    assert.match(report, /services\/api\/migrations\/applied\/001\.sql/);
    assert.match(report, /api-service:lint \[passed, 42ms\]/);

    // Filtering by session ID
    const s1Summary = summarizeTrace(readTraceFile(traceFile, { sessionId: "s1" }));
    assert.equal(s1Summary.totalEvents, 3);
    assert.deepEqual(s1Summary.sessions, ["s1"]);

    // CLI invocation succeeds on existing trace and returns 1 on missing file
    assert.equal(runCli(["trace", "--root", repo], repo), 0);
    assert.equal(runCli(["trace", "missing.jsonl", "--root", repo], repo), 1);
  });
});
