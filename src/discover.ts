import fs from "node:fs";
import path from "node:path";
import {
  anchorGlobToManifestDir,
  anchorToManifestDir,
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
}

/**
 * Scan `repoRoot` for all `.microharness.json` manifests, validate them,
 * and normalize all paths relative to their declaring manifest directory.
 */
export function discoverEnvironments(
  repoRoot: string,
  options: DiscoverOptions = {},
): DiscoveryResult {
  const absRoot = path.resolve(repoRoot);
  const ignoredDirs = options.ignoredDirs ?? DEFAULT_IGNORED_DIRS;
  const manifestPaths: string[] = [];

  walkDir(absRoot, ignoredDirs, manifestPaths);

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

    environments.push({
      name: envName,
      dir: manifestDir,
      manifestPath,
      manifestRelPath,
      cwd,
      instructions,
      affects,
      checks: {
        fast: normalizeProfileChecks(manifestDir, manifest.checks?.fast),
        full: normalizeProfileChecks(manifestDir, manifest.checks?.full),
      },
      denyPaths,
    });
  }

  environments.sort(compareEnvOrder);
  errors.sort((a, b) => a.manifestRelPath.localeCompare(b.manifestRelPath));

  return {
    repoRoot: absRoot,
    environments,
    errors,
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

function walkDir(dirPath: string, ignoredDirs: ReadonlySet<string>, results: string[]): void {
  const entries = fs.readdirSync(dirPath, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));

  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (ignoredDirs.has(entry.name)) {
        continue;
      }
      walkDir(path.join(dirPath, entry.name), ignoredDirs, results);
    } else if (entry.isFile() && entry.name === MANIFEST_FILENAME) {
      results.push(path.join(dirPath, entry.name));
    }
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
