import fs from "node:fs";
import path from "node:path";
import { isPathIgnored, loadIgnoreFile, normalizeIgnorePattern } from "./ignore.ts";
import {
  anchorGlobToManifestDir,
  anchorToManifestDir,
  canonicalizePath,
  toPosixRelPath,
} from "./paths.ts";
import { validateManifest } from "./schema.ts";
import {
  MANIFEST_FILENAME,
  type DenyRule,
  type DiscoveredEnvironment,
  type DiscoveredProfileChecks,
  type DiscoveryError,
  type DiscoveryResult,
  type ProfileChecks,
} from "./types.ts";
import { inferWorkspaceAffects } from "./workspace-graph.ts";

export const DEFAULT_IGNORED_DIRS = new Set([
  ".git",
  ".hg",
  ".svn",
  "node_modules",
  "dist",
  "build",
  "out",
  ".next",
  ".nuxt",
  ".turbo",
  ".venv",
  "venv",
  "__pycache__",
  ".mypy_cache",
  ".pytest_cache",
  "target",
  "vendor",
]);

export interface DiscoverOptions {
  ignoredDirs?: ReadonlySet<string>;
  /** Additional repo-relative glob patterns to ignore during discovery. */
  ignorePatterns?: readonly string[];
}

/**
 * Scan `repoRoot` for all `.microharness.json` manifests (honoring `.microharnessignore`
 * and manifest `ignore` rules), validate them, normalize all paths, and infer reverse
 * workspace dependencies (`inferredAffects`).
 */
export function discoverEnvironments(
  repoRoot: string,
  options: DiscoverOptions = {},
): DiscoveryResult {
  const absRoot = canonicalizePath(repoRoot);
  const ignoredDirs = options.ignoredDirs ?? DEFAULT_IGNORED_DIRS;
  const rootIgnorePatterns = [
    ...loadIgnoreFile(absRoot),
    ...(options.ignorePatterns ?? []).flatMap((p) => normalizeIgnorePattern("", p)),
  ];

  const allObservedIgnores = new Set<string>(rootIgnorePatterns);
  const manifestPaths: string[] = [];

  walkDir(absRoot, absRoot, ignoredDirs, rootIgnorePatterns, allObservedIgnores, manifestPaths);

  const environments: DiscoveredEnvironment[] = [];
  const errors: DiscoveryError[] = [];

  for (const manifestPath of manifestPaths) {
    const manifestRelPath = toPosixRelPath(path.relative(absRoot, manifestPath));
    const manifestDir = toPosixRelPath(path.relative(absRoot, path.dirname(manifestPath)));

    let rawJson: unknown;
    try {
      const content = fs.readFileSync(manifestPath, "utf8").replace(/^\uFEFF/, "");
      rawJson = JSON.parse(content);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      errors.push({
        manifestPath,
        manifestRelPath,
        errors: [`Failed to parse JSON: ${message}`],
      });
      continue;
    }

    const validation = validateManifest(rawJson);
    if (!validation.valid || !validation.manifest) {
      errors.push({
        manifestPath,
        manifestRelPath,
        errors: validation.errors,
      });
      continue;
    }

    const manifest = validation.manifest;
    const envName = manifest.name ?? (manifestDir === "" ? "root" : manifestDir);
    const pathErrors: string[] = [];

    let cwd = manifestDir;
    if (manifest.cwd !== undefined) {
      try {
        cwd = anchorToManifestDir(manifestDir, manifest.cwd);
      } catch (err) {
        pathErrors.push(err instanceof Error ? err.message : String(err));
      }
    }

    const rawInstructions =
      manifest.instructions === undefined
        ? []
        : Array.isArray(manifest.instructions)
          ? manifest.instructions
          : [manifest.instructions];

    const instructions: string[] = [];
    for (const instr of rawInstructions) {
      try {
        instructions.push(anchorToManifestDir(manifestDir, instr));
      } catch (err) {
        pathErrors.push(err instanceof Error ? err.message : String(err));
      }
    }

    const affects: string[] = [];
    for (const affect of manifest.affects ?? []) {
      try {
        affects.push(anchorToManifestDir(manifestDir, affect));
      } catch (err) {
        pathErrors.push(err instanceof Error ? err.message : String(err));
      }
    }

    if (pathErrors.length > 0) {
      errors.push({
        manifestPath,
        manifestRelPath,
        errors: pathErrors,
      });
      continue;
    }

    const denyPaths: DenyRule[] = (manifest.denyPaths ?? []).map((rawPattern) => ({
      rawPattern,
      pattern: anchorGlobToManifestDir(manifestDir, rawPattern),
      sourceManifest: manifestRelPath,
      sourceEnv: envName,
    }));

    const ignore = (manifest.ignore ?? []).flatMap((p) => normalizeIgnorePattern(manifestDir, p));

    environments.push({
      name: envName,
      dir: manifestDir,
      manifestPath,
      manifestRelPath,
      cwd,
      instructions,
      affects,
      inferredAffects: [],
      autoAffects: manifest.autoAffects ?? true,
      ignore,
      checks: {
        fast: normalizeProfileChecks(manifestDir, manifest.checks?.fast),
        full: normalizeProfileChecks(manifestDir, manifest.checks?.full),
      },
      denyPaths,
    });
  }

  environments.sort(compareEnvOrder);
  errors.sort((a, b) => a.manifestRelPath.localeCompare(b.manifestRelPath));

  // Automatically infer reverse workspace dependencies between discovered environments
  const inferredMap = inferWorkspaceAffects(absRoot, environments);
  for (const env of environments) {
    env.inferredAffects = inferredMap.get(env.dir) ?? [];
  }

  return {
    repoRoot: absRoot,
    environments,
    errors,
    ignoredPatterns: Array.from(allObservedIgnores).sort(),
  };
}

function normalizeProfileChecks(
  manifestDir: string,
  rawChecks: ProfileChecks | undefined,
): DiscoveredProfileChecks {
  const normalized: DiscoveredProfileChecks = {};
  if (!rawChecks) {
    return normalized;
  }
  for (const [checkName, def] of Object.entries(rawChecks)) {
    if (def === null) {
      normalized[checkName] = null;
      continue;
    }
    if (typeof def === "string") {
      normalized[checkName] = { command: def, match: [] };
      continue;
    }
    const rawPatterns =
      def.match === undefined ? [] : Array.isArray(def.match) ? def.match : [def.match];
    normalized[checkName] = {
      command: def.cmd,
      match: rawPatterns.map((p) => anchorGlobToManifestDir(manifestDir, p)),
    };
  }
  return normalized;
}

function peekManifestIgnorePatterns(manifestPath: string, manifestDir: string): string[] {
  try {
    const raw = JSON.parse(
      fs.readFileSync(manifestPath, "utf8").replace(/^\uFEFF/, ""),
    ) as Record<string, unknown>;
    if (!Array.isArray(raw.ignore)) {
      return [];
    }
    const out: string[] = [];
    for (const item of raw.ignore) {
      if (typeof item === "string" && item.trim() !== "") {
        out.push(...normalizeIgnorePattern(manifestDir, item));
      }
    }
    return out;
  } catch {
    return [];
  }
}

function walkDir(
  absRoot: string,
  dirPath: string,
  ignoredDirs: ReadonlySet<string>,
  activeIgnorePatterns: readonly string[],
  allObservedIgnores: Set<string>,
  results: string[],
): void {
  const entries = fs.readdirSync(dirPath, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));

  let nextIgnorePatterns = activeIgnorePatterns;
  const manifestEntry = entries.find((e) => e.isFile() && e.name === MANIFEST_FILENAME);
  if (manifestEntry) {
    const manifestPath = path.join(dirPath, manifestEntry.name);
    const manifestRel = toPosixRelPath(path.relative(absRoot, manifestPath));
    if (!isPathIgnored(manifestRel, activeIgnorePatterns)) {
      results.push(manifestPath);
      const manifestDir = toPosixRelPath(path.relative(absRoot, dirPath));
      const localIgnores = peekManifestIgnorePatterns(manifestPath, manifestDir);
      if (localIgnores.length > 0) {
        for (const pat of localIgnores) allObservedIgnores.add(pat);
        nextIgnorePatterns = [...activeIgnorePatterns, ...localIgnores];
      }
    }
  }

  for (const entry of entries) {
    if (!entry.isDirectory()) {
      continue;
    }
    if (ignoredDirs.has(entry.name)) {
      continue;
    }
    const childPath = path.join(dirPath, entry.name);
    const childRel = toPosixRelPath(path.relative(absRoot, childPath));
    if (isPathIgnored(childRel, nextIgnorePatterns)) {
      continue;
    }
    walkDir(absRoot, childPath, ignoredDirs, nextIgnorePatterns, allObservedIgnores, results);
  }
}

/**
 * Deterministic ordering: root ("") first, then shallower directories before deeper ones,
 * then lexicographical order.
 */
function compareEnvOrder(a: DiscoveredEnvironment, b: DiscoveredEnvironment): number {
  const depthA = a.dir === "" ? 0 : a.dir.split("/").length;
  const depthB = b.dir === "" ? 0 : b.dir.split("/").length;
  if (depthA !== depthB) {
    return depthA - depthB;
  }
  return a.dir.localeCompare(b.dir);
}
