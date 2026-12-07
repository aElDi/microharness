import { matchGlob } from "./paths.ts";
import type { DiscoveryResult, ResolvedCheck, ResolvedPathContext } from "./types.ts";

export function formatDiscoveryReport(discovery: DiscoveryResult): string {
  const lines: string[] = [];
  lines.push(`Repository: ${discovery.repoRoot}`);
  lines.push(`Environments found: ${discovery.environments.length}`);

  if (discovery.environments.length > 0) {
    lines.push("");
    for (const env of discovery.environments) {
      const dirLabel = env.dir === "" ? "." : env.dir;
      const fastCount = Object.values(env.checks.fast).filter((v) => v !== null).length;
      const fullCount = Object.values(env.checks.full).filter((v) => v !== null).length;
      const affectsCount = new Set([
        ...env.affects,
        ...env.inferredAffects.map((a) => a.targetDir),
      ]).size;
      const affectsPart = affectsCount > 0 ? `, affects: ${affectsCount}` : "";
      lines.push(
        `  - ${env.name} (${dirLabel})  [manifest: ${env.manifestRelPath}, fast: ${fastCount}, full: ${fullCount}, deny: ${env.denyPaths.length}${affectsPart}]`,
      );
    }
  }

  if (discovery.errors.length > 0) {
    lines.push("");
    lines.push(`Validation errors (${discovery.errors.length}):`);
    for (const err of discovery.errors) {
      lines.push(`  ! ${err.manifestRelPath}`);
      for (const msg of err.errors) {
        lines.push(`      - ${msg}`);
      }
    }
  }

  return lines.join("\n");
}

export function formatExplainReport(ctx: ResolvedPathContext): string {
  const lines: string[] = [];

  lines.push(`Target: ${ctx.targetPath || "."}`);
  lines.push(
    `Status: ${ctx.denied ? "DENIED" : "ALLOWED"}${ctx.primaryEnv ? ` (primary: ${ctx.primaryEnv.name})` : " (no matching environment)"}`,
  );
  lines.push(`Effective cwd: ${ctx.cwd || "."}`);

  lines.push("");
  lines.push("Inheritance chain (root -> leaf):");
  if (ctx.chain.length === 0) {
    lines.push("  (none)");
  } else {
    ctx.chain.forEach((env, index) => {
      lines.push(`  ${index + 1}. ${env.name}  <-- ${env.manifestRelPath}`);
    });
  }

  lines.push("");
  lines.push("Instructions:");
  if (ctx.instructions.length === 0) {
    lines.push("  (none)");
  } else {
    for (const instr of ctx.instructions) {
      const status = instr.exists ? "ok" : "MISSING";
      lines.push(`  - ${instr.path} [${status}] (from ${instr.sourceEnv})`);
    }
  }

  lines.push("");
  lines.push("Checks (fast):");
  appendChecks(lines, ctx.checks.fast, ctx.targetPath);

  lines.push("");
  lines.push("Checks (full):");
  appendChecks(lines, ctx.checks.full, ctx.targetPath);

  lines.push("");
  lines.push("Deny rules (monotonic):");
  if (ctx.denyPaths.length === 0) {
    lines.push("  (none)");
  } else {
    const matchedPatterns = new Set(ctx.matchedDenyRules.map((r) => `${r.sourceManifest}:${r.pattern}`));
    for (const rule of ctx.denyPaths) {
      const hit = matchedPatterns.has(`${rule.sourceManifest}:${rule.pattern}`) ? " [MATCHED]" : "";
      lines.push(`  - ${rule.pattern} (from ${rule.sourceEnv})${hit}`);
    }
  }

  lines.push("");
  lines.push("Affects (transitive):");
  if (ctx.affectDetails.length === 0) {
    lines.push("  (none)");
  } else {
    for (const affect of ctx.affectDetails) {
      const dirLabel = affect.dir || ".";
      const tag =
        affect.source === "inferred"
          ? `[inferred via ${affect.via ?? "workspace"}]`
          : "[declared]";
      lines.push(`  - ${dirLabel} (${affect.envName}) ${tag}`);
    }
  }

  return lines.join("\n");
}

function appendChecks(lines: string[], checks: ResolvedCheck[], targetPath: string): void {
  if (checks.length === 0) {
    lines.push("  (none)");
    return;
  }
  for (const check of checks) {
    let matchInfo = "";
    if (check.match.length > 0) {
      const hit = targetPath !== "" && check.match.some((p) => matchGlob(targetPath, p));
      matchInfo = `, match: ${check.match.join("|")} (${hit ? "matched" : "unmatched"})`;
    }
    lines.push(
      `  - ${check.name}: ${check.command}  [cwd: ${check.cwd || "."}, from ${check.sourceEnv}${matchInfo}]`,
    );
  }
}
