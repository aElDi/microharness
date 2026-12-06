import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { discoverEnvironments } from "../src/discover.ts";
import { formatScaffoldReport, scaffoldEnvironments } from "../src/scaffold.ts";

function makeTempRepo(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "mh-scaffold-"));
}

function writeFile(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, "utf8");
}

describe("scaffoldEnvironments", () => {
  const tempDirs: string[] = [];

  after(() => {
    for (const dir of tempDirs) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("detects Node, Python, Rust, Go, Makefile, and AGENTS.md and produces valid manifests", () => {
    const repo = makeTempRepo();
    tempDirs.push(repo);

    writeFile(path.join(repo, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
    writeFile(path.join(repo, "AGENTS.md"), "# Root rules\n");
    writeFile(path.join(repo, ".env.example"), "API_KEY=\n");

    writeFile(
      path.join(repo, "apps/web/package.json"),
      JSON.stringify({
        name: "@acme/web",
        scripts: {
          lint: "eslint .",
          typecheck: "tsc --noEmit",
          test: "vitest run",
        },
      }),
    );
    writeFile(path.join(repo, "apps/web/AGENTS.md"), "# Web rules\n");

    writeFile(
      path.join(repo, "services/api/pyproject.toml"),
      '[tool.ruff]\nline-length = 100\n[tool.pytest.ini_options]\ntestpaths = ["tests"]\n[tool.mypy]\nstrict = true\n',
    );
    writeFile(path.join(repo, "crates/core/Cargo.toml"), '[package]\nname = "core"\n');
    writeFile(path.join(repo, "cmd/worker/go.mod"), "module example.com/worker\n");

    // 1. Dry-run plans without writing files
    const dry = scaffoldEnvironments(repo, { dryRun: true });
    assert.equal(dry.candidates.length, 5);
    assert.ok(dry.candidates.every((c) => c.action === "planned"));
    assert.equal(fs.existsSync(path.join(repo, ".microharness.json")), false);

    // 2. Real run creates all 5 manifests
    const created = scaffoldEnvironments(repo);
    assert.equal(created.candidates.length, 5);
    assert.ok(created.candidates.every((c) => c.action === "created"));

    const report = formatScaffoldReport(created);
    assert.match(report, /\[CREATE\] \.microharness\.json/);
    assert.match(report, /\[CREATE\] apps\/web\/\.microharness\.json/);
    assert.match(report, /\[CREATE\] services\/api\/\.microharness\.json/);

    // 3. Re-running without --force skips existing manifests
    const second = scaffoldEnvironments(repo);
    assert.ok(second.candidates.every((c) => c.action === "skipped-exists"));

    // 4. Re-running with --force overwrites
    const forced = scaffoldEnvironments(repo, { force: true });
    assert.ok(forced.candidates.every((c) => c.action === "overwritten"));

    // 5. Every scaffolded manifest passes strict schema validation in `discoverEnvironments`
    const discovery = discoverEnvironments(repo);
    assert.equal(discovery.errors.length, 0);
    assert.equal(discovery.environments.length, 5);

    const webEnv = discovery.environments.find((e) => e.dir === "apps/web")!;
    assert.equal(webEnv.name, "@acme/web");
    assert.equal(webEnv.checks.full.test?.command, "pnpm test");
    assert.equal(webEnv.checks.fast.typecheck?.command, "pnpm typecheck");

    const apiEnv = discovery.environments.find((e) => e.dir === "services/api")!;
    assert.equal(apiEnv.checks.fast.lint?.command, "ruff check {{file}}");
    assert.deepEqual(apiEnv.checks.fast.lint?.match, ["services/api/**/*.py"]);
    assert.equal(apiEnv.checks.full.test?.command, "pytest -q");
    assert.equal(apiEnv.checks.full.typecheck?.command, "mypy .");
  });
});
