import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { discoverEnvironments } from "../src/discover.ts";
import { toRepoRelPath } from "../src/paths.ts";
import { getSessionStatePath } from "../src/state.ts";

function makeTempRepo(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "mh-discover-"));
}

function writeJson(filePath: string, data: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2), "utf8");
}

describe("discoverEnvironments", () => {
  const tempDirs: string[] = [];

  after(() => {
    for (const dir of tempDirs) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("discovers manifests in root-to-leaf deterministic order and skips ignored dirs", () => {
    const repo = makeTempRepo();
    tempDirs.push(repo);

    writeJson(path.join(repo, ".microharness.json"), {
      name: "root",
      instructions: "./AGENTS.md",
      denyPaths: ["secrets/**"],
    });
    writeJson(path.join(repo, "services/api/.microharness.json"), {
      name: "api-service",
      instructions: "./AGENTS.md",
      checks: {
        fast: { lint: "ruff check {{file}}" },
        full: { test: "pytest -q" },
      },
      denyPaths: ["migrations/applied/**"],
    });
    writeJson(path.join(repo, "apps/web/.microharness.json"), {
      name: "web-app",
    });
    // Should be ignored
    writeJson(path.join(repo, "node_modules/pkg/.microharness.json"), {
      name: "should-ignore",
    });

    const result = discoverEnvironments(repo);
    assert.equal(result.errors.length, 0);
    assert.deepEqual(
      result.environments.map((e) => e.name),
      ["root", "apps/web", "api-service"].map((_, i) =>
        i === 0 ? "root" : i === 1 ? "web-app" : "api-service",
      ),
    );
    assert.deepEqual(
      result.environments.map((e) => e.dir),
      ["", "apps/web", "services/api"],
    );

    const apiEnv = result.environments.find((e) => e.name === "api-service")!;
    assert.deepEqual(apiEnv.instructions, ["services/api/AGENTS.md"]);
    assert.equal(apiEnv.denyPaths[0]?.pattern, "services/api/migrations/applied/**");
  });

  it("reports validation errors for invalid schema, unknown fields, and escaping paths", () => {
    const repo = makeTempRepo();
    tempDirs.push(repo);

    writeJson(path.join(repo, "bad-schema/.microharness.json"), {
      unknownField: true,
      checks: {
        medium: { lint: "eslint ." },
      },
    });
    writeJson(path.join(repo, "bad-path/.microharness.json"), {
      affects: ["../../outside-repo"],
    });
    fs.mkdirSync(path.join(repo, "bad-json"), { recursive: true });
    fs.writeFileSync(path.join(repo, "bad-json/.microharness.json"), "{ invalid json", "utf8");

    const result = discoverEnvironments(repo);
    assert.equal(result.environments.length, 0);
    assert.equal(result.errors.length, 3);
    assert.deepEqual(
      result.errors.map((e) => e.manifestRelPath),
      [
        "bad-json/.microharness.json",
        "bad-path/.microharness.json",
        "bad-schema/.microharness.json",
      ],
    );
  });

  it("validates and anchors object check definitions with `match` globs", () => {
    const repo = makeTempRepo();
    tempDirs.push(repo);

    writeJson(path.join(repo, "services/api/.microharness.json"), {
      name: "api",
      checks: {
        fast: {
          lint: { cmd: "ruff check {{file}}", match: ["**/*.py"] },
        },
      },
    });
    writeJson(path.join(repo, "bad-check/.microharness.json"), {
      checks: {
        fast: {
          lint: { cmd: "", match: [], extra: 1 },
        },
      },
    });

    const result = discoverEnvironments(repo);
    assert.equal(result.environments.length, 1);
    assert.deepEqual(result.environments[0]?.checks.fast.lint, {
      command: "ruff check {{file}}",
      match: ["services/api/**/*.py"],
    });
    assert.equal(result.errors.length, 1);
    assert.equal(result.errors[0]?.manifestRelPath, "bad-check/.microharness.json");
  });

  it("handles UTF-8 BOM in .microharness.json files (Windows editors / PowerShell)", () => {
    const repo = makeTempRepo();
    tempDirs.push(repo);

    const manifestPath = path.join(repo, ".microharness.json");
    fs.writeFileSync(manifestPath, `\uFEFF${JSON.stringify({ name: "bom-root" })}`, "utf8");

    const result = discoverEnvironments(repo);
    assert.equal(result.errors.length, 0);
    assert.equal(result.environments.length, 1);
    assert.equal(result.environments[0]?.name, "bom-root");
  });

  it("resolves paths and session state consistently across symlinked repo roots", (t) => {
    const parent = makeTempRepo();
    tempDirs.push(parent);

    const realRepo = path.join(parent, "real-repo");
    const linkRepo = path.join(parent, "link-repo");
    fs.mkdirSync(path.join(realRepo, "services/api"), { recursive: true });
    try {
      fs.symlinkSync(realRepo, linkRepo, process.platform === "win32" ? "junction" : "dir");
    } catch (err) {
      if (process.platform === "win32" && (err as NodeJS.ErrnoException).code === "EPERM") {
        t.skip("junction creation not permitted in restricted Windows environment");
        return;
      }
      throw err;
    }

    // Simulate macOS `/var` -> `/private/var`: real repoRoot vs symlinked baseDir + non-existent target
    const rel = toRepoRelPath(realRepo, "services/api/migrations/applied/001.sql", linkRepo);
    assert.equal(rel, "services/api/migrations/applied/001.sql");

    // Absolute target via symlinked root against canonical repoRoot
    const absViaLink = path.join(linkRepo, "services/api/migrations/applied/001.sql");
    assert.equal(
      toRepoRelPath(realRepo, absViaLink),
      "services/api/migrations/applied/001.sql",
    );

    // Session state path hashes identically via symlink or canonical path
    assert.equal(
      getSessionStatePath(realRepo, "ses_1"),
      getSessionStatePath(linkRepo, "ses_1"),
    );
  });
});
