import { execFileSync } from "node:child_process";
import path from "node:path";
import { canonicalizePath, toPosixRelPath } from "./paths.ts";

/**
 * Find the Git repository root starting from `startDir`, falling back to `startDir`
 * if not inside a Git repository.
 */
export function findRepoRoot(startDir: string): string {
  const absStart = canonicalizePath(startDir);
  try {
    const out = execFileSync("git", ["rev-parse", "--show-toplevel"], {
      cwd: absStart,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (out) {
      return canonicalizePath(out);
    }
  } catch {
    // Fallback to the given directory when git is unavailable or not a git repo
  }
  return absStart;
}

/**
 * Parse `git status --porcelain=v1 -z -uall` output into a deduplicated list
 * of repo-relative POSIX paths. Includes both source and destination paths for renames/copies.
 */
export function parseGitPorcelainZ(output: string): string[] {
  const paths = new Set<string>();
  const tokens = output.split("\0");
  let i = 0;

  while (i < tokens.length) {
    const entry = tokens[i];
    i++;
    if (!entry || entry.length < 4) {
      continue;
    }

    const status = entry.slice(0, 2);
    const firstPath = entry.slice(3);
    if (firstPath) {
      paths.add(toPosixRelPath(firstPath));
    }

    // In `-z` porcelain v1 format, renames (R) and copies (C) emit a second NUL-delimited path (orig path).
    if (status.includes("R") || status.includes("C")) {
      const origPath = tokens[i];
      i++;
      if (origPath) {
        paths.add(toPosixRelPath(origPath));
      }
    }
  }

  return Array.from(paths).sort();
}

/**
 * Return all modified, staged, deleted, renamed, and untracked file paths in `repoRoot`.
 */
export function getGitChangedPaths(repoRoot: string): string[] {
  const output = execFileSync("git", ["status", "--porcelain=v1", "-z", "-uall"], {
    cwd: repoRoot,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  return parseGitPorcelainZ(output);
}
