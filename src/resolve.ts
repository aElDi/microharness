import fs from "node:fs";
import path from "node:path";
import { isWithinDir, matchGlob, toRepoRelPath } from "./paths.ts";
import type {
  CheckProfile,
  DenyRule,
  DiscoveredEnvironment,
  DiscoveryResult,
  ResolvedCheck,
  ResolvedInstruction,
  ResolvedPathContext,
} from "./types.ts";

/**
 * Deterministically resolve the effective MicroHarness environment context
 * for a given file or directory path inside `discovery.repoRoot`.
 */
export function resolvePathContext(
  discovery: DiscoveryResult,
  targetPath: string,
  baseDir = discovery.repoRoot,
): ResolvedPathContext {
  const targetRelPath = toRepoRelPath(discovery.repoRoot, targetPath, baseDir);

  // Environments are already ordered shallow -> deep, so filtering preserves root -> leaf order.
  const chain = discovery.environments.filter((env) => isWithinDir(env.dir, targetRelPath));
  const primaryEnv = chain.length > 0 ? chain[chain.length - 1]! : null;
  const cwd = primaryEnv ? primaryEnv.cwd : "";

  const instructions = resolveInstructions(discovery.repoRoot, chain);
  const fastChecks = mergeChecks(chain, "fast");
  const fullChecks = mergeChecks(chain, "full");

  // Strictly monotonic accumulation: child manifests can only add deny rules.
  const denyPaths: DenyRule[] = [];
  for (const env of chain) {
    denyPaths.push(...env.denyPaths);
  }

  const matchedDenyRules = denyPaths.filter((rule) => matchGlob(targetRelPath, rule.pattern));
  const affects = resolveTransitiveAffects(discovery.environments, chain);

  return {
    repoRoot: discovery.repoRoot,
    targetPath: targetRelPath,
    chain,
    primaryEnv,
    cwd,
    instructions,
    checks: {
      fast: fastChecks,
      full: fullChecks,
    },
    denyPaths,
    matchedDenyRules,
    denied: matchedDenyRules.length > 0,
    affects,
  };
}

function resolveInstructions(
  repoRoot: string,
  chain: DiscoveredEnvironment[],
): ResolvedInstruction[] {
  const seen = new Set<string>();
  const resolved: ResolvedInstruction[] = [];

  for (const env of chain) {
    for (const instrRelPath of env.instructions) {
      if (seen.has(instrRelPath)) {
        continue;
      }
      seen.add(instrRelPath);
      const absPath = path.join(repoRoot, instrRelPath);
      resolved.push({
        path: instrRelPath,
        exists: fs.existsSync(absPath),
        sourceEnv: env.name,
        sourceManifest: env.manifestRelPath,
      });
    }
  }

  return resolved;
}

function mergeChecks(
  chain: DiscoveredEnvironment[],
  profile: CheckProfile,
): ResolvedCheck[] {
  const merged = new Map<string, ResolvedCheck>();

  for (const env of chain) {
    const profileChecks = env.checks[profile];
    for (const [checkName, def] of Object.entries(profileChecks)) {
      if (def === null) {
        // Explicit opt-out of an inherited check by name
        merged.delete(checkName);
        continue;
      }
      merged.set(checkName, {
        name: checkName,
        profile,
        command: def.command,
        match: [...def.match],
        cwd: env.cwd,
        sourceEnv: env.name,
        sourceManifest: env.manifestRelPath,
      });
    }
  }

  return Array.from(merged.values());
}

/**
 * Resolve affected environment directories transitively with cycle protection.
 */
function resolveTransitiveAffects(
  allEnvironments: DiscoveredEnvironment[],
  chain: DiscoveredEnvironment[],
): string[] {
  const envByDir = new Map<string, DiscoveredEnvironment>();
  for (const env of allEnvironments) {
    envByDir.set(env.dir, env);
  }

  const visited = new Set<string>(chain.map((env) => env.dir));
  const queue: string[] = [];
  const result: string[] = [];

  for (const env of chain) {
    for (const targetDir of env.affects) {
      if (!visited.has(targetDir)) {
        visited.add(targetDir);
        result.push(targetDir);
        queue.push(targetDir);
      }
    }
  }

  while (queue.length > 0) {
    const currentDir = queue.shift()!;
    const affectedEnv = envByDir.get(currentDir);
    if (!affectedEnv) {
      continue;
    }
    for (const nextDir of affectedEnv.affects) {
      if (!visited.has(nextDir)) {
        visited.add(nextDir);
        result.push(nextDir);
        queue.push(nextDir);
      }
    }
  }

  return result;
}
