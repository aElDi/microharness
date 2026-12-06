import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { planChecks, runChecks } from "../src/check.ts";
import { discoverEnvironments } from "../src/discover.ts";

function makeTempRepo(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "mh-check-"));
}

function writeJson(filePath: string, data: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2), "utf8");
}

describe("planChecks & runChecks", () => {
  const tempDirs: string[] = [];

  after(() => {
    for (const dir of tempDirs) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("expands {{file}} relative to cwd, batches {{files}}, and triggers downstream affects without duplicating", () => {
    const repo = makeTempRepo();
    tempDirs.push(repo);

    writeJson(path.join(repo, "packages/shared/.microharness.json"), {
      name: "shared",
      affects: ["../../services/api", "../../apps/web"],
      checks: {
        fast: { lint: "eslint {{files}}" },
        full: { typecheck: "tsc --noEmit" },
      },
    });
    writeJson(path.join(repo, "services/api/.microharness.json"), {
      name: "api",
      checks: {
        fast: { lint: "ruff check {{file}}" },
        full: { test: "pytest -q" },
      },
    });
    writeJson(path.join(repo, "apps/web/.microharness.json"), {
      name: "web",
      checks: {
        full: { typecheck: "npm run typecheck" },
      },
    });

    const discovery = discoverEnvironments(repo);

    // Fast profile on two files in packages/shared + one file in services/api
    const fastPlan = planChecks(
      discovery,
      ["packages/shared/a.ts", "packages/shared/b.ts", "services/api/src/user.py"],
      "fast",
    );
    assert.deepEqual(
      fastPlan.checks.map((c) => ({ cwd: c.cwd, cmd: c.command })),
      [
        { cwd: "packages/shared", cmd: "eslint a.ts b.ts" },
        { cwd: "services/api", cmd: "ruff check src/user.py" },
      ],
    );

    // Full profile on only packages/shared triggers api and web via `affects`
    const fullPlan = planChecks(discovery, ["packages/shared/a.ts"], "full");
    assert.deepEqual(
      fullPlan.checks.map((c) => ({ env: c.sourceEnv, cwd: c.cwd, cmd: c.command })),
      [
        { env: "web", cwd: "apps/web", cmd: "npm run typecheck" },
        { env: "shared", cwd: "packages/shared", cmd: "tsc --noEmit" },
        { env: "api", cwd: "services/api", cmd: "pytest -q" },
      ],
    );
  });

  it("executes checks in their cwd, captures pass/fail status, and writes JSONL trace", () => {
    const repo = makeTempRepo();
    tempDirs.push(repo);

    writeJson(path.join(repo, "services/ok/.microharness.json"), {
      name: "ok-svc",
      checks: {
        full: {
          pass: 'node -e "process.exit(0)"',
        },
      },
    });
    writeJson(path.join(repo, "services/fail/.microharness.json"), {
      name: "fail-svc",
      checks: {
        full: {
          broken: 'node -e "console.error(\'boom\'); process.exit(1)"',
        },
      },
    });

    const discovery = discoverEnvironments(repo);
    const traceFile = path.join(repo, "trace.jsonl");

    const okRun = runChecks(discovery, {
      profile: "full",
      paths: ["services/ok/index.ts"],
      traceFile,
      sessionId: "sess-1",
    });
    assert.equal(okRun.passed, true);
    assert.equal(okRun.results.length, 1);
    assert.equal(okRun.results[0]?.status, "passed");

    const failRun = runChecks(discovery, {
      profile: "full",
      paths: ["services/fail/index.ts"],
      traceFile,
      sessionId: "sess-1",
    });
    assert.equal(failRun.passed, false);
    assert.equal(failRun.results[0]?.status, "failed");
    assert.match(failRun.results[0]?.stderr ?? "", /boom/);

    const traceLines = fs
      .readFileSync(traceFile, "utf8")
      .trim()
      .split(/\r?\n/)
      .map((line) => JSON.parse(line) as { event: string; sessionId: string });
    assert.equal(traceLines.length, 2);
    assert.equal(traceLines[0]?.event, "check");
    assert.equal(traceLines[0]?.sessionId, "sess-1");
  });

  it("respects `match` globs so unrelated files do not trigger language linters or tests", () => {
    const repo = makeTempRepo();
    tempDirs.push(repo);

    writeJson(path.join(repo, "services/api/.microharness.json"), {
      name: "api",
      checks: {
        fast: {
          lint: {
            cmd: "ruff check {{files}}",
            match: ["**/*.py"],
          },
          docs: {
            cmd: "markdownlint {{file}}",
            match: "**/*.md",
          },
        },
        full: {
          pytest: {
            cmd: "pytest -q",
            match: ["**/*.py"],
          },
        },
      },
    });

    const discovery = discoverEnvironments(repo);

    // Editing only README.md must NOT trigger ruff or pytest
    const docsOnlyFast = planChecks(discovery, ["services/api/README.md"], "fast");
    assert.deepEqual(
      docsOnlyFast.checks.map((c) => c.command),
      ["markdownlint README.md"],
    );

    const docsOnlyFull = planChecks(discovery, ["services/api/README.md"], "full");
    assert.equal(docsOnlyFull.checks.length, 0);

    // Editing both README.md and a.py passes ONLY a.py to ruff {{files}}
    const mixedFast = planChecks(
      discovery,
      ["services/api/README.md", "services/api/src/a.py"],
      "fast",
    );
    assert.deepEqual(
      mixedFast.checks.map((c) => ({ name: c.name, cmd: c.command })),
      [
        { name: "docs", cmd: "markdownlint README.md" },
        { name: "lint", cmd: "ruff check src/a.py" },
      ],
    );
  });
});
