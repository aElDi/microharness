import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { discoverEnvironments } from "../src/discover.ts";
import { formatExplainReport } from "../src/explain.ts";
import { resolvePathContext } from "../src/resolve.ts";

function makeTempRepo(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "mh-resolve-"));
}

function writeFile(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, "utf8");
}

function writeJson(filePath: string, data: unknown): void {
  writeFile(filePath, JSON.stringify(data, null, 2));
}

describe("resolvePathContext", () => {
  const tempDirs: string[] = [];

  after(() => {
    for (const dir of tempDirs) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("merges checks by key per profile, supports null opt-out, and keeps denyPaths monotonic", () => {
    const repo = makeTempRepo();
    tempDirs.push(repo);

    writeFile(path.join(repo, "AGENTS.md"), "# Root rules\n");
    writeFile(path.join(repo, "services/api/AGENTS.md"), "# API rules\n");

    writeJson(path.join(repo, ".microharness.json"), {
      name: "root",
      instructions: "./AGENTS.md",
      checks: {
        fast: {
          format: "prettier --check {{file}}",
          lint: "root-lint {{file}}",
        },
        full: {
          security: "gitleaks detect",
          test: "root-test",
        },
      },
      denyPaths: [".env*", "infra/prod/**"],
    });

    writeJson(path.join(repo, "services/api/.microharness.json"), {
      name: "api-service",
      instructions: ["./AGENTS.md", "./MISSING.md"],
      checks: {
        fast: {
          format: null, // Explicitly disable root's prettier check for Python service
          lint: "ruff check {{file}}", // Override root's lint
        },
        full: {
          test: "pytest -q", // Override root's test; keep root's security
        },
      },
      denyPaths: ["migrations/applied/**"],
    });

    const discovery = discoverEnvironments(repo);
    assert.equal(discovery.errors.length, 0);

    const ctx = resolvePathContext(discovery, "services/api/src/auth.py");
    assert.equal(ctx.denied, false);
    assert.equal(ctx.primaryEnv?.name, "api-service");
    assert.equal(ctx.cwd, "services/api");
    assert.deepEqual(
      ctx.chain.map((e) => e.name),
      ["root", "api-service"],
    );

    // Instructions ordered root -> leaf with exists flag
    assert.deepEqual(
      ctx.instructions.map((i) => ({ path: i.path, exists: i.exists })),
      [
        { path: "AGENTS.md", exists: true },
        { path: "services/api/AGENTS.md", exists: true },
        { path: "services/api/MISSING.md", exists: false },
      ],
    );

    // Fast checks: `format` removed via null, `lint` overridden by api-service
    assert.deepEqual(
      ctx.checks.fast.map((c) => ({ name: c.name, command: c.command, cwd: c.cwd })),
      [{ name: "lint", command: "ruff check {{file}}", cwd: "services/api" }],
    );

    // Full checks: `security` inherited from root, `test` overridden by api-service
    assert.deepEqual(
      ctx.checks.full.map((c) => ({ name: c.name, command: c.command, cwd: c.cwd })),
      [
        { name: "security", command: "gitleaks detect", cwd: "" },
        { name: "test", command: "pytest -q", cwd: "services/api" },
      ],
    );

    // Monotonic denyPaths contain both root and api-service patterns
    assert.deepEqual(
      ctx.denyPaths.map((d) => d.pattern),
      [".env*", "infra/prod/**", "services/api/migrations/applied/**"],
    );

    // Explain report formats cleanly
    const report = formatExplainReport(ctx);
    assert.match(report, /Status: ALLOWED \(primary: api-service\)/);
    assert.match(report, /ruff check \{\{file\}\}/);
  });

  it("resolves transitive affects with cycle protection", () => {
    const repo = makeTempRepo();
    tempDirs.push(repo);

    writeJson(path.join(repo, "packages/shared/.microharness.json"), {
      name: "shared",
      affects: ["../../services/api"],
    });
    writeJson(path.join(repo, "services/api/.microharness.json"), {
      name: "api",
      affects: ["../../apps/web"],
    });
    writeJson(path.join(repo, "apps/web/.microharness.json"), {
      name: "web",
      // Intentional cycle back to shared
      affects: ["../../packages/shared"],
    });

    const discovery = discoverEnvironments(repo);
    const ctx = resolvePathContext(discovery, "packages/shared/user.ts");
    assert.deepEqual(ctx.affects, ["services/api", "apps/web"]);
  });
});
