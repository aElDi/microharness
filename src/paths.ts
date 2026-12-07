import fs from "node:fs";
import path from "node:path";

/**
 * Resolve symlinks on the nearest existing ancestor of `inputPath` while preserving
 * non-existent trailing path segments. This keeps symlinked roots (such as macOS
 * `/var` -> `/private/var`) consistent with `process.cwd()` and `git rev-parse`.
 */
export function canonicalizePath(inputPath: string): string {
  const abs = path.resolve(inputPath);
  const tail: string[] = [];
  let current = abs;

  while (true) {
    try {
      const real = fs.realpathSync.native ? fs.realpathSync.native(current) : fs.realpathSync(current);
      return tail.length === 0 ? real : path.join(real, ...tail.reverse());
    } catch {
      const parent = path.dirname(current);
      if (parent === current) {
        return abs;
      }
      tail.push(path.basename(current));
      current = parent;
    }
  }
}

/**
 * Convert any OS-specific path to a normalized POSIX path without leading "./" or trailing "/".
 * Repository root is represented as "".
 */
export function toPosixRelPath(inputPath: string): string {
  const replaced = inputPath.replace(/\\/g, "/");
  const normalized = path.posix.normalize(replaced);
  if (normalized === "." || normalized === "./" || normalized === "/") {
    return "";
  }
  return normalized.replace(/^\/+/, "").replace(/\/+$/, "");
}

/**
 * Resolve a filesystem path (absolute or relative to `cwd`) into a repo-relative POSIX path.
 * Throws if the resolved path escapes `repoRoot`.
 */
export function toRepoRelPath(repoRoot: string, targetPath: string, baseDir = repoRoot): string {
  const absRoot = canonicalizePath(repoRoot);
  const resolvedTarget = path.isAbsolute(targetPath)
    ? path.resolve(targetPath)
    : path.resolve(baseDir, targetPath);
  const absTarget = canonicalizePath(resolvedTarget);

  const rel = path.relative(absRoot, absTarget);
  if (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new Error(`Path "${targetPath}" escapes repository root "${absRoot}"`);
  }
  return toPosixRelPath(rel);
}

/**
 * Anchor a manifest-local relative path (e.g. "./AGENTS.md" or "../../apps/web")
 * against the manifest's repo-relative directory (`manifestDir`).
 */
export function anchorToManifestDir(manifestDir: string, relPath: string): string {
  const cleanRel = relPath.replace(/\\/g, "/");
  const joined = manifestDir === "" ? cleanRel : path.posix.join(manifestDir, cleanRel);
  const normalized = path.posix.normalize(joined);

  if (normalized === ".." || normalized.startsWith("../")) {
    throw new Error(
      `Relative path "${relPath}" in "${manifestDir || "."}" escapes repository root`,
    );
  }
  return normalized === "." ? "" : normalized.replace(/\/+$/, "");
}

/**
 * Anchor a manifest-local glob pattern (e.g. "migrations/applied/**")
 * to the manifest's repo-relative directory.
 */
export function anchorGlobToManifestDir(manifestDir: string, rawPattern: string): string {
  const cleaned = rawPattern.replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+/, "");
  if (manifestDir === "") {
    return cleaned;
  }
  return `${manifestDir}/${cleaned}`;
}

/**
 * Returns true if `envDir` is an ancestor directory of (or equal to) `targetRelPath`.
 */
export function isWithinDir(envDir: string, targetRelPath: string): boolean {
  if (envDir === "") {
    return true;
  }
  return targetRelPath === envDir || targetRelPath.startsWith(`${envDir}/`);
}

/**
 * Compile a POSIX glob pattern into a RegExp.
 * Supports `*`, `**`, `?`, and single-level `{a,b}` brace alternation.
 */
export function globToRegExp(glob: string): RegExp {
  const normalized = glob.replace(/\\/g, "/").replace(/^\.\//, "");
  let regex = "^";
  let i = 0;

  while (i < normalized.length) {
    const ch = normalized[i]!;

    if (ch === "*") {
      if (normalized[i + 1] === "*") {
        // Consume all consecutive `*`
        while (normalized[i] === "*") i++;
        if (normalized[i] === "/") {
          // `**/` matches zero or more directories
          regex += "(?:.*/)?";
          i++;
        } else {
          // Trailing `**` matches anything
          regex += ".*";
        }
      } else {
        regex += "[^/]*";
        i++;
      }
      continue;
    }

    if (ch === "?") {
      regex += "[^/]";
      i++;
      continue;
    }

    if (ch === "{") {
      const closeIdx = normalized.indexOf("}", i + 1);
      if (closeIdx !== -1) {
        const body = normalized.slice(i + 1, closeIdx);
        const parts = body.split(",").map(escapeRegExp);
        regex += `(?:${parts.join("|")})`;
        i = closeIdx + 1;
        continue;
      }
    }

    regex += escapeRegExp(ch);
    i++;
  }

  regex += "$";
  return new RegExp(regex);
}

/**
 * Match a repo-relative POSIX path against a repo-relative POSIX glob pattern.
 */
export function matchGlob(targetRelPath: string, pattern: string): boolean {
  const normalizedTarget = toPosixRelPath(targetRelPath);
  const re = globToRegExp(pattern);
  return re.test(normalizedTarget);
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
