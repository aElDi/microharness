import { getGitChangedPaths } from "./git.ts";
import { resolvePathContext } from "./resolve.ts";
import type { DenyRule, DiscoveryResult } from "./types.ts";

export interface GuardViolation {
  targetPath: string;
  rules: DenyRule[];
}

export interface GuardResult {
  allowed: boolean;
  checkedPaths: string[];
  violations: GuardViolation[];
}

/**
 * Check a single target path against monotonic `denyPaths` rules.
 */
export function guardPath(
  discovery: DiscoveryResult,
  targetPath: string,
  baseDir = discovery.repoRoot,
): GuardResult {
  const ctx = resolvePathContext(discovery, targetPath, baseDir);
  if (ctx.denied) {
    return {
      allowed: false,
      checkedPaths: [ctx.targetPath],
      violations: [{ targetPath: ctx.targetPath, rules: ctx.matchedDenyRules }],
    };
  }
  return {
    allowed: true,
    checkedPaths: [ctx.targetPath],
    violations: [],
  };
}

/**
 * Post-hoc diff guard: check all changed/untracked/renamed paths reported by Git.
 */
export function guardDiff(discovery: DiscoveryResult): GuardResult {
  const changedPaths = getGitChangedPaths(discovery.repoRoot);
  return guardPaths(discovery, changedPaths);
}

/**
 * Check an explicit list of repo-relative paths against monotonic `denyPaths` rules.
 */
export function guardPaths(discovery: DiscoveryResult, relPaths: string[]): GuardResult {
  const violations: GuardViolation[] = [];
  const checkedPaths: string[] = [];

  for (const relPath of relPaths) {
    const ctx = resolvePathContext(discovery, relPath, discovery.repoRoot);
    checkedPaths.push(ctx.targetPath);
    if (ctx.denied) {
      violations.push({
        targetPath: ctx.targetPath,
        rules: ctx.matchedDenyRules,
      });
    }
  }

  return {
    allowed: violations.length === 0,
    checkedPaths,
    violations,
  };
}

export function formatGuardReport(result: GuardResult): string {
  if (result.allowed) {
    return `ALLOWED (${result.checkedPaths.length} path${result.checkedPaths.length === 1 ? "" : "s"} checked)`;
  }

  const lines: string[] = [
    `BLOCKED (${result.violations.length} violation${result.violations.length === 1 ? "" : "s"}):`,
  ];
  for (const violation of result.violations) {
    const matched = violation.rules
      .map((r) => `${r.pattern} (${r.sourceEnv})`)
      .join(", ");
    lines.push(`  - ${violation.targetPath} matched: ${matched}`);
  }
  return lines.join("\n");
}
