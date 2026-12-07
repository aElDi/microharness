import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { planChecks } from "../src/check.ts";
import { discoverEnvironments } from "../src/discover.ts";
import { formatExplainReport } from "../src/explain.ts";
import { resolvePathContext } from "../src/resolve.ts";
import { scaffoldEnvironments } from "../src/scaffold.ts";

function makeTempRepo(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "mh-graph-"));
}

function writeFile(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, "utf8");
}

function writeJson(filePath: string, data: unknown): void {
  writeFile(filePath, JSON.stringify(data, null, 2));
}

describe("auto-inferred workspace dependency graph & ignore rules", () => {
  const tempDirs: string[] = [];

  after(() => {
    for (const dir of tempDirs) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("infers reverse affects automatically from package.json, Cargo.toml, go.mod, and pyproject.toml", () => {
    const repo = makeTempRepo();
    tempDirs.push(repo);

    // 1. JS/TS workspace packages (zero manual `affects`!)
    writeJson(path.join(repo, "packages/ui/.microharness.json"), {
      name: "ui-kit",
      checks: { full: { test: "npm test" } },
    });
    writeJson(path.join(repo, "packages/ui/package.json"), {
      name: "@acme/ui",
    });

    writeJson(path.join(repo, "apps/web/.microharness.json"), {
      name: "web-app",
      checks: { full: { typecheck: "npm run typecheck" } },
    });
    writeJson(path.join(repo, "apps/web/package.json"), {
      name: "@acme/web",
      dependencies: { "@acme/ui": "workspace:*" },
    });

    writeJson(path.join(repo, "apps/admin/.microharness.json"), {
      name: "admin-app",
      checks: { full: { typecheck: "npm run typecheck" } },
    });
    writeJson(path.join(repo, "apps/admin/package.json"), {
      name: "@acme/admin",
      dependencies: { "ui-local": "file:../../packages/ui" },
    });

    // 2. Rust workspace crates
    writeJson(path.join(repo, "crates/core/.microharness.json"), {
      name: "rust-core",
      checks: { full: { test: "cargo test" } },
    });
    writeFile(path.join(repo, "crates/core/Cargo.toml"), '[package]\nname = "core"\n');

    writeJson(path.join(repo, "crates/cli/.microharness.json"), {
      name: "rust-cli",
      checks: { full: { test: "cargo test" } },
    });
    writeFile(
      path.join(repo, "crates/cli/Cargo.toml"),
      '[package]\nname = "cli"\n[dependencies]\ncore = { path = "../core" }\n',
    );

    // 3. Go modules with replace + require
    writeJson(path.join(repo, "go/pkg/.microharness.json"), { name: "go-pkg" });
    writeFile(path.join(repo, "go/pkg/go.mod"), "module example.com/pkg\n");

    writeJson(path.join(repo, "go/svc/.microharness.json"), {
      name: "go-svc",
      checks: { full: { test: "go test ./..." } },
    });
    writeFile(
      path.join(repo, "go/svc/go.mod"),
      "module example.com/svc\nrequire example.com/pkg v0.0.0\nreplace example.com/pkg => ../pkg\n",
    );

    // 4. Python local path dependency
    writeJson(path.join(repo, "py/common/.microharness.json"), { name: "py-common" });
    writeFile(path.join(repo, "py/common/pyproject.toml"), '[project]\nname = "common"\n');

    writeJson(path.join(repo, "py/api/.microharness.json"), {
      name: "py-api",
      checks: { full: { test: "pytest -q" } },
    });
    writeFile(
      path.join(repo, "py/api/pyproject.toml"),
      '[tool.poetry.dependencies]\ncommon = { path = "../common", develop = true }\n',
    );

    const discovery = discoverEnvironments(repo);
    assert.equal(discovery.errors.length, 0);

    // JS/TS: editing packages/ui automatically affects apps/admin and apps/web
    const uiCtx = resolvePathContext(discovery, "packages/ui/src/Button.tsx");
    assert.deepEqual(uiCtx.affects, ["apps/admin", "apps/web"]);
    assert.equal(uiCtx.affectDetails[0]?.source, "inferred");
    assert.equal(uiCtx.affectDetails[0]?.via, "package.json");

    const explainOut = formatExplainReport(uiCtx);
    assert.match(explainOut, /apps\/web \(web-app\) \[inferred via package\.json\]/);

    // `planChecks` automatically schedules web-app and admin-app typechecks!
    const plan = planChecks(discovery, ["packages/ui/src/Button.tsx"], "full");
    assert.deepEqual(
      plan.checks.map((c) => c.sourceEnv),
      ["admin-app", "web-app", "ui-kit"],
    );

    // Rust, Go, Python inferred edges
    assert.deepEqual(
      resolvePathContext(discovery, "crates/core/src/lib.rs").affects,
      ["crates/cli"],
    );
    assert.deepEqual(
      resolvePathContext(discovery, "go/pkg/util.go").affects,
      ["go/svc"],
    );
    assert.deepEqual(
      resolvePathContext(discovery, "py/common/models.py").affects,
      ["py/api"],
    );
  });

  it("supports opting out via `autoAffects: false`", () => {
    const repo = makeTempRepo();
    tempDirs.push(repo);

    writeJson(path.join(repo, "packages/lib/.microharness.json"), {
      name: "lib",
      autoAffects: false,
    });
    writeJson(path.join(repo, "packages/lib/package.json"), { name: "@acme/lib" });

    writeJson(path.join(repo, "apps/app/.microharness.json"), { name: "app" });
    writeJson(path.join(repo, "apps/app/package.json"), {
      name: "@acme/app",
      dependencies: { "@acme/lib": "workspace:*" },
    });

    const discovery = discoverEnvironments(repo);
    assert.deepEqual(resolvePathContext(discovery, "packages/lib/index.ts").affects, []);
  });

  it("respects `.microharnessignore` and manifest `ignore` rules in discover and scaffold", () => {
    const repo = makeTempRepo();
    tempDirs.push(repo);

    writeFile(path.join(repo, ".microharnessignore"), "# Ignore demo fixtures\nexamples/**\n");
    writeJson(path.join(repo, ".microharness.json"), {
      $schema: "./microharness.schema.json",
      name: "root",
      ignore: ["fixtures/**"],
    });
    writeJson(path.join(repo, "services/api/.microharness.json"), { name: "api" });
    writeJson(path.join(repo, "examples/demo/.microharness.json"), { name: "demo" });
    writeJson(path.join(repo, "fixtures/broken/.microharness.json"), {
      unknownFieldThatShouldBeIgnored: true,
    });
    writeFile(path.join(repo, "examples/demo/package.json"), '{"name":"demo"}');
    writeFile(path.join(repo, "fixtures/sample/package.json"), '{"name":"sample"}');

    const discovery = discoverEnvironments(repo);
    assert.equal(discovery.errors.length, 0);
    assert.deepEqual(
      discovery.environments.map((e) => e.name),
      ["root", "api"],
    );

    const scaffold = scaffoldEnvironments(repo, { dryRun: true });
    assert.deepEqual(
      scaffold.candidates.map((c) => c.dir),
      [],
    );
  });
});
