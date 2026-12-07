import fs from "node:fs";
import path from "node:path";
import { anchorGlobToManifestDir, matchGlob } from "./paths.ts";
import { IGNORE_FILENAME } from "./types.ts";

/**
 * Read `.microharnessignore` from `repoRoot` if present.
 * Supports `#` comments, blank lines, and gitignore-style trailing `/` directory globs.
 */
export function loadIgnoreFile(repoRoot: string): string[] {
  const ignorePath = path.join(path.resolve(repoRoot), IGNORE_FILENAME);
  if (!fs.existsSync(ignorePath)) {
    return [];
  }

  const content = fs.readFileSync(ignorePath, "utf8").replace(/^\uFEFF/, "");
  const patterns: string[] = [];

  for (const rawLine of content.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      continue;
    }
    patterns.push(...normalizeIgnorePattern("", trimmed));
  }

  return Array.from(new Set(patterns));
}

/**
 * Normalize a single ignore pattern anchored to `manifestDir`.
 * Directory patterns like `examples/` or `examples/**` also match `examples` itself
 * so tree traversal skips descending into the directory immediately.
 */
export function normalizeIgnorePattern(manifestDir: string, rawPattern: string): string[] {
  const cleaned = rawPattern.replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+/, "");
  if (!cleaned) {
    return [];
  }

  const out: string[] = [];

  if (cleaned.endsWith("/")) {
    const base = cleaned.replace(/\/+$/, "");
    if (base) {
      out.push(anchorGlobToManifestDir(manifestDir, base));
      out.push(anchorGlobToManifestDir(manifestDir, `${base}/**`));
    }
    return out;
  }

  const anchored = anchorGlobToManifestDir(manifestDir, cleaned);
  out.push(anchored);

  if (anchored.endsWith("/**")) {
    const base = anchored.slice(0, -3);
    if (base) {
      out.push(base);
    }
  } else if (!anchored.includes("*") && !anchored.includes("?")) {
    // Plain directory path like "examples" should also ignore descendants
    out.push(`${anchored}/**`);
  }

  return out;
}

/**
 * Returns true if a repo-relative POSIX path matches any active ignore pattern.
 */
export function isPathIgnored(relPath: string, patterns: readonly string[]): boolean {
  if (!relPath || patterns.length === 0) {
    return false;
  }
  return patterns.some((pattern) => matchGlob(relPath, pattern));
}
