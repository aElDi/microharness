import fs from "node:fs";
import path from "node:path";
import { DEFAULT_IGNORED_DIRS } from "./discover.ts";
import { isPathIgnored, loadIgnoreFile, normalizeIgnorePattern } from "./ignore.ts";
import { toPosixRelPath } from "./paths.ts";
import {
  MANIFEST_FILENAME,
  type CheckDefinition,
  type MicroHarnessManifest,
} from "./types.ts";

export interface ScaffoldCandidate {
  /** Repo-relative POSIX directory path ("" for repo root). */
  dir: string;
  /** Repo-relative POSIX path to `.microharness.json`. */
  manifestRelPath: string;
  /** Absolute path to `.microharness.json`. */
  manifestPath: string;
  /** Markers that triggered detection (e.g. "package.json", "pyproject.toml"). */
  detectedBy: string[];
  /** Generated manifest draft. */
  manifest: MicroHarnessManifest;
  /** Status of this candidate during scaffold execution. */
  action: "created" | "overwritten" | "skipped-exists" | "planned";
}

export interface ScaffoldOptions {
  dryRun?: boolean;
  force?: boolean;
  ignoredDirs?: ReadonlySet<string>;
  ignorePatterns?: readonly string[];
}

export interface ScaffoldResult {
  repoRoot: string;
  dryRun: boolean;
  candidates: ScaffoldCandidate[];
}

/**
 * Scan a repository for project directories (`package.json`, `pyproject.toml`, `Cargo.toml`,
 * `go.mod`, `Makefile`, `AGENTS.md`) and generate `.microharness.json` drafts.
 */
export function scaffoldEnvironments(
  repoRoot: string,
  options: ScaffoldOptions = {},
): ScaffoldResult {
  const absRoot = path.resolve(repoRoot);
  const dryRun = options.dryRun ?? false;
  const force = options.force ?? false;
  const ignoredDirs = options.ignoredDirs ?? DEFAULT_IGNORED_DIRS;

  const packageManager = detectNodePackageManager(absRoot);
  const rootIgnorePatterns = [
    ...loadIgnoreFile(absRoot),
    ...(options.ignorePatterns ?? []).flatMap((p) => normalizeIgnorePattern("", p)),
  ];
  const candidates: ScaffoldCandidate[] = [];

  walkAndDetect(
    absRoot,
    absRoot,
    ignoredDirs,
    rootIgnorePatterns,
    packageManager,
    dryRun,
    force,
    candidates,
  );

  candidates.sort((a, b) => {
    const depthA = a.dir === "" ? 0 : a.dir.split("/").length;
    const depthB = b.dir === "" ? 0 : b.dir.split("/").length;
    if (depthA !== depthB) return depthA - depthB;
    return a.dir.localeCompare(b.dir);
  });

  return {
    repoRoot: absRoot,
    dryRun,
    candidates,
  };
}

function walkAndDetect(
  absRoot: string,
  currentDir: string,
  ignoredDirs: ReadonlySet<string>,
  activeIgnorePatterns: readonly string[],
  rootPm: string,
  dryRun: boolean,
  force: boolean,
  results: ScaffoldCandidate[],
): void {
  const entries = fs.readdirSync(currentDir, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));

  const fileNames = new Set(entries.filter((e) => e.isFile()).map((e) => e.name));
  const dirRel = toPosixRelPath(path.relative(absRoot, currentDir));

  let nextIgnorePatterns = activeIgnorePatterns;
  if (fileNames.has(MANIFEST_FILENAME)) {
    try {
      const existing = JSON.parse(
        fs.readFileSync(path.join(currentDir, MANIFEST_FILENAME), "utf8").replace(/^\uFEFF/, ""),
      ) as Record<string, unknown>;
      if (Array.isArray(existing.ignore)) {
        const localIgnores = existing.ignore
          .filter((i): i is string => typeof i === "string" && i.trim() !== "")
          .flatMap((p) => normalizeIgnorePattern(dirRel, p));
        if (localIgnores.length > 0) {
          nextIgnorePatterns = [...activeIgnorePatterns, ...localIgnores];
        }
      }
    } catch {
      // Ignore malformed existing manifest while scaffolding
    }
  }

  const candidate = detectDirectoryManifest(currentDir, dirRel, fileNames, rootPm);
  if (candidate) {
    const manifestPath = path.join(currentDir, MANIFEST_FILENAME);
    const manifestRelPath = dirRel === "" ? MANIFEST_FILENAME : `${dirRel}/${MANIFEST_FILENAME}`;
    const exists = fs.existsSync(manifestPath);

    let action: ScaffoldCandidate["action"];
    if (exists && !force) {
      action = "skipped-exists";
    } else if (dryRun) {
      action = "planned";
    } else {
      fs.writeFileSync(manifestPath, `${JSON.stringify(candidate.manifest, null, 2)}\n`, "utf8");
      action = exists ? "overwritten" : "created";
    }

    results.push({
      dir: dirRel,
      manifestRelPath,
      manifestPath,
      detectedBy: candidate.detectedBy,
      manifest: candidate.manifest,
      action,
    });
  }

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (ignoredDirs.has(entry.name)) continue;
    // Avoid recursing into hidden tool dirs (.claude, .codex, .opencode, .grok, etc.)
    if (entry.name.startsWith(".")) continue;
    const childPath = path.join(currentDir, entry.name);
    const childRel = toPosixRelPath(path.relative(absRoot, childPath));
    if (isPathIgnored(childRel, nextIgnorePatterns)) continue;
    walkAndDetect(
      absRoot,
      childPath,
      ignoredDirs,
      nextIgnorePatterns,
      rootPm,
      dryRun,
      force,
      results,
    );
  }
}

function detectDirectoryManifest(
  absDir: string,
  dirRel: string,
  fileNames: Set<string>,
  rootPm: string,
): { detectedBy: string[]; manifest: MicroHarnessManifest } | null {
  const detectedBy: string[] = [];
  const fast: Record<string, CheckDefinition> = {};
  const full: Record<string, CheckDefinition> = {};
  const denyPaths: string[] = [];
  let customName: string | undefined;

  // 1. Node / TypeScript (`package.json`)
  if (fileNames.has("package.json")) {
    detectedBy.push("package.json");
    const pm = detectNodePackageManager(absDir, rootPm);
    try {
      const raw = fs.readFileSync(path.join(absDir, "package.json"), "utf8").replace(/^\uFEFF/, "");
      const pkg = JSON.parse(raw) as {
        name?: unknown;
        scripts?: Record<string, unknown>;
      };
      if (typeof pkg.name === "string" && pkg.name.trim() !== "") {
        customName = pkg.name.trim();
      }
      const scripts = pkg.scripts ?? {};
      const runCmd = (script: string): string =>
        pm === "npm" ? `npm run ${script}` : `${pm} ${script}`;

      if (typeof scripts.lint === "string") {
        fast.lint = {
          cmd: runCmd("lint"),
          match: ["**/*.{ts,tsx,js,jsx,mjs,cjs}"],
        };
        full.lint = runCmd("lint");
      }
      if (typeof scripts.typecheck === "string") {
        fast.typecheck = {
          cmd: runCmd("typecheck"),
          match: ["**/*.{ts,tsx}"],
        };
        full.typecheck = runCmd("typecheck");
      } else if (typeof scripts.check === "string") {
        full.check = runCmd("check");
      }
      if (typeof scripts.test === "string") {
        full.test = pm === "npm" ? "npm test" : `${pm} test`;
      }
    } catch {
      // Ignore malformed package.json
    }
  }

  // 2. Python (`pyproject.toml` / `pytest.ini`)
  if (fileNames.has("pyproject.toml") || fileNames.has("pytest.ini")) {
    const marker = fileNames.has("pyproject.toml") ? "pyproject.toml" : "pytest.ini";
    detectedBy.push(marker);
    let content = "";
    try {
      content = fs.readFileSync(path.join(absDir, marker), "utf8");
    } catch {
      // Ignore read errors
    }

    if (content.includes("ruff") || fileNames.has("ruff.toml") || fileNames.has(".ruff.toml")) {
      fast.lint = { cmd: "ruff check {{file}}", match: ["**/*.py"] };
      full.lint = { cmd: "ruff check .", match: ["**/*.py"] };
    }
    if (content.includes("pytest") || fileNames.has("pytest.ini")) {
      full.test = "pytest -q";
    }
    if (content.includes("mypy")) {
      full.typecheck = { cmd: "mypy .", match: ["**/*.py"] };
    }
  }

  // 3. Rust (`Cargo.toml`)
  if (fileNames.has("Cargo.toml")) {
    detectedBy.push("Cargo.toml");
    fast.check = { cmd: "cargo check", match: ["**/*.rs"] };
    full.test = "cargo test";
  }

  // 4. Go (`go.mod`)
  if (fileNames.has("go.mod")) {
    detectedBy.push("go.mod");
    fast.vet = { cmd: "go vet ./...", match: ["**/*.go"] };
    full.test = "go test ./...";
  }

  // 5. Makefile fallback targets
  if (fileNames.has("Makefile")) {
    detectedBy.push("Makefile");
    try {
      const makeContent = fs.readFileSync(path.join(absDir, "Makefile"), "utf8");
      if (!fast.lint && /^lint\s*:/m.test(makeContent)) {
        full.lint = "make lint";
      }
      if (!full.test && /^test\s*:/m.test(makeContent)) {
        full.test = "make test";
      }
      if (!full.typecheck && /^typecheck\s*:/m.test(makeContent)) {
        full.typecheck = "make typecheck";
      }
    } catch {
      // Ignore read errors
    }
  }

  // 6. Prose instructions (`AGENTS.md` or `CLAUDE.md`)
  let instructions: string | undefined;
  if (fileNames.has("AGENTS.md")) {
    instructions = "./AGENTS.md";
    if (detectedBy.length === 0) {
      detectedBy.push("AGENTS.md");
    }
  } else if (fileNames.has("CLAUDE.md")) {
    instructions = "./CLAUDE.md";
    if (detectedBy.length === 0) {
      detectedBy.push("CLAUDE.md");
    }
  }

  if (detectedBy.length === 0) {
    return null;
  }

  // Conservative default denyPaths for root `.env*` if `.env` or `.env.example` exists
  if (dirRel === "" && (fileNames.has(".env") || fileNames.has(".env.example"))) {
    denyPaths.push(".env*");
  }

  const manifest: MicroHarnessManifest = {
    name: customName ?? (dirRel === "" ? "root" : path.posix.basename(dirRel)),
  };

  if (instructions) {
    manifest.instructions = instructions;
  }

  const hasFast = Object.keys(fast).length > 0;
  const hasFull = Object.keys(full).length > 0;
  if (hasFast || hasFull) {
    manifest.checks = {};
    if (hasFast) manifest.checks.fast = fast;
    if (hasFull) manifest.checks.full = full;
  }

  if (denyPaths.length > 0) {
    manifest.denyPaths = denyPaths;
  }

  return { detectedBy, manifest };
}

function detectNodePackageManager(dir: string, fallback = "npm"): string {
  if (fs.existsSync(path.join(dir, "pnpm-lock.yaml"))) return "pnpm";
  if (fs.existsSync(path.join(dir, "yarn.lock"))) return "yarn";
  if (fs.existsSync(path.join(dir, "bun.lockb")) || fs.existsSync(path.join(dir, "bun.lock"))) {
    return "bun";
  }
  if (fs.existsSync(path.join(dir, "package-lock.json"))) return "npm";
  return fallback;
}

export function formatScaffoldReport(result: ScaffoldResult): string {
  const lines: string[] = [];
  lines.push(
    `Repository: ${result.repoRoot}${result.dryRun ? " (dry-run)" : ""} | Candidates: ${result.candidates.length}`,
  );

  if (result.candidates.length === 0) {
    lines.push("No project manifests or AGENTS.md files detected.");
    return lines.join("\n");
  }

  lines.push("");
  for (const item of result.candidates) {
    const tag =
      item.action === "created"
        ? "CREATE"
        : item.action === "overwritten"
          ? "UPDATE"
          : item.action === "skipped-exists"
            ? "SKIP"
            : "PLAN";
    const fastNames = Object.keys(item.manifest.checks?.fast ?? {});
    const fullNames = Object.keys(item.manifest.checks?.full ?? {});
    lines.push(
      `[${tag}] ${item.manifestRelPath}  (name: ${item.manifest.name ?? "root"}, from: ${item.detectedBy.join(", ")})`,
    );
    if (fastNames.length > 0 || fullNames.length > 0) {
      lines.push(
        `       checks: fast=[${fastNames.join(", ")}] full=[${fullNames.join(", ")}]`,
      );
    }
  }

  return lines.join("\n");
}
