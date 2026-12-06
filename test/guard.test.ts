import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { runChecks } from "../src/check.ts";
import { discoverEnvironments } from "../src/discover.ts";
import { getGitChangedPaths, parseGitPorcelainZ } from "../src/git.ts";
import { guardDiff, guardPath, guardPaths } from "../src/guard.ts";

function makeTempRepo(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "mh-guard-"));
}

function writeFile(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, "utf8");
}

function writeJson(filePath: string, data: unknown): void {
  writeFile(filePath, JSON.stringify(data, null, 2));
}

describe("guard & git porcelain parsing", () => {
  const tempDirs: string[] = [];

  after(() => {
    for (const dir of tempDirs) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("blocks paths matching either root or nested denyPaths", () => {
    const repo = makeTempRepo();
    tempDirs.push(repo);

    writeJson(path.join(repo, ".microharness.json"), {
      name: "root",
      denyPaths: ["secrets/**"],
    });
    writeJson(path.join(repo, "services/api/.microharness.json"), {
      name: "api",
      denyPaths: ["migrations/applied/**"],
    });

    const discovery = discoverEnvironments(repo);

    const ok = guardPath(discovery, "services/api/src/user.py");
    assert.equal(ok.allowed, true);
    assert.equal(ok.violations.length, 0);

    const blockedNested = guardPath(discovery, "services/api/migrations/applied/001_init.sql");
    assert.equal(blockedNested.allowed, false);
    assert.equal(blockedNested.violations.length, 1);
    assert.equal(blockedNested.violations[0]?.rules[0]?.sourceEnv, "api");

    const batch = guardPaths(discovery, [
      "services/api/src/user.py",
      "secrets/prod.key",
      "services/api/migrations/applied/002.sql",
    ]);
    assert.equal(batch.allowed, false);
    assert.equal(batch.violations.length, 2);
  });

  it("parses git status --porcelain=v1 -z -uall including renames and spaces", () => {
    const raw =
      " M services/api/src/auth.py\0" +
      "?? apps/web/src/new file.tsx\0" +
      "R  services/api/migrations/new.sql\0services/api/migrations/applied/001.sql\0";

    const parsed = parseGitPorcelainZ(raw);
    assert.deepEqual(parsed, [
      "apps/web/src/new file.tsx",
      "services/api/migrations/applied/001.sql",
      "services/api/migrations/new.sql",
      "services/api/src/auth.py",
    ]);
  });

  it("enforces guard --diff and check --changed against a real git working tree", () => {
    const repo = makeTempRepo();
    tempDirs.push(repo);

    writeJson(path.join(repo, "services/api/.microharness.json"), {
      name: "api",
      denyPaths: ["migrations/applied/**"],
      checks: {
        fast: {
          lint: {
            cmd: "ruff check {{file}}",
            match: ["**/*.py"],
          },
        },
      },
    });
    writeFile(path.join(repo, "services/api/src/app.py"), "print('v1')\n");
    writeFile(path.join(repo, "services/api/migrations/applied/001.sql"), "SELECT 1;\n");

    const git = (args: string[]): string =>
      execFileSync("git", args, { cwd: repo, encoding: "utf8" });

    git(["init"]);
    git(["config", "user.email", "test@example.com"]);
    git(["config", "user.name", "Test User"]);
    git(["add", "."]);
    git(["commit", "-m", "initial"]);

    // Clean repo: no changed files
    assert.deepEqual(getGitChangedPaths(repo), []);

    // Edit allowed Python file
    writeFile(path.join(repo, "services/api/src/app.py"), "print('v2')\n");
    const discovery = discoverEnvironments(repo);

    const diffOk = guardDiff(discovery);
    assert.equal(diffOk.allowed, true);
    assert.deepEqual(diffOk.checkedPaths, ["services/api/src/app.py"]);

    const dryCheck = runChecks(discovery, {
      changed: true,
      profile: "fast",
      dryRun: true,
    });
    assert.equal(dryCheck.plan.checks.length, 1);
    assert.equal(dryCheck.plan.checks[0]?.command, "ruff check src/app.py");

    // Simulate accidental edit to applied migration via shell/bash
    writeFile(path.join(repo, "services/api/migrations/applied/001.sql"), "DROP TABLE users;\n");
    const diffBlocked = guardDiff(discovery);
    assert.equal(diffBlocked.allowed, false);
    assert.equal(diffBlocked.violations.length, 1);
    assert.equal(diffBlocked.violations[0]?.targetPath, "services/api/migrations/applied/001.sql");
  });
});
