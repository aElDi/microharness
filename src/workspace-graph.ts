import fs from "node:fs";
import path from "node:path";
import { anchorToManifestDir } from "./paths.ts";
import type { DiscoveredEnvironment, InferredAffect } from "./types.ts";

/**
 * Infer reverse workspace dependency edges (`provider env -> consumer env`) across
 * JS/TS (`package.json`), Rust (`Cargo.toml`), Go (`go.mod`), and Python (`pyproject.toml`).
 *
 * Returns a map from `providerEnv.dir` to sorted, deduplicated `InferredAffect[]`.
 */
export function inferWorkspaceAffects(
  repoRoot: string,
  environments: readonly DiscoveredEnvironment[],
): Map<string, InferredAffect[]> {
  const envByDir = new Map<string, DiscoveredEnvironment>();
  for (const env of environments) {
    envByDir.set(env.dir, env);
  }

  // Index known package/module identifiers across discovered environments
  const nodeEnvByPkgName = new Map<string, DiscoveredEnvironment>();
  const goEnvByModule = new Map<string, DiscoveredEnvironment>();

  const parsedNodePkgs = new Map<
    string,
    { name?: string; deps: Array<{ depName: string; spec: string }> }
  >();

  for (const env of environments) {
    const absDir = env.dir === "" ? repoRoot : path.join(repoRoot, env.dir);

    const pkgJsonPath = path.join(absDir, "package.json");
    if (fs.existsSync(pkgJsonPath)) {
      const parsed = readPackageJson(pkgJsonPath);
      if (parsed) {
        parsedNodePkgs.set(env.dir, parsed);
        if (parsed.name) {
          nodeEnvByPkgName.set(parsed.name, env);
        }
      }
    }

    const goModPath = path.join(absDir, "go.mod");
    if (fs.existsSync(goModPath)) {
      const modName = readGoModuleName(goModPath);
      if (modName) {
        goEnvByModule.set(modName, env);
      }
    }
  }

  // providerDir -> (consumerDir -> InferredAffect)
  const edges = new Map<string, Map<string, InferredAffect>>();

  const addEdge = (
    providerEnv: DiscoveredEnvironment,
    consumerEnv: DiscoveredEnvironment,
    via: string,
    reason: string,
  ): void => {
    if (providerEnv.dir === consumerEnv.dir) {
      return;
    }
    if (!providerEnv.autoAffects) {
      return;
    }
    let byConsumer = edges.get(providerEnv.dir);
    if (!byConsumer) {
      byConsumer = new Map<string, InferredAffect>();
      edges.set(providerEnv.dir, byConsumer);
    }
    if (!byConsumer.has(consumerEnv.dir)) {
      byConsumer.set(consumerEnv.dir, {
        targetDir: consumerEnv.dir,
        via,
        reason,
      });
    }
  };

  for (const consumer of environments) {
    const absDir = consumer.dir === "" ? repoRoot : path.join(repoRoot, consumer.dir);

    // 1. JS / TS (`package.json`)
    const nodePkg = parsedNodePkgs.get(consumer.dir);
    if (nodePkg) {
      for (const { depName, spec } of nodePkg.deps) {
        if (spec.startsWith("file:") || spec.startsWith("link:")) {
          const rawRel = spec.slice(5).trim();
          const provider = resolveEnvByRelativePath(envByDir, consumer.dir, rawRel);
          if (provider) {
            addEdge(
              provider,
              consumer,
              "package.json",
              `${consumer.name} depends on ${depName} (${spec})`,
            );
            continue;
          }
        }
        const providerByName = nodeEnvByPkgName.get(depName);
        if (providerByName) {
          addEdge(
            providerByName,
            consumer,
            "package.json",
            `${consumer.name} depends on ${depName}`,
          );
        }
      }
    }

    // 2. Rust (`Cargo.toml`)
    const cargoPath = path.join(absDir, "Cargo.toml");
    if (fs.existsSync(cargoPath)) {
      for (const relPath of extractCargoLocalDepPaths(cargoPath)) {
        const provider = resolveEnvByRelativePath(envByDir, consumer.dir, relPath);
        if (provider) {
          addEdge(
            provider,
            consumer,
            "Cargo.toml",
            `${consumer.name} references local crate ${relPath}`,
          );
        }
      }
    }

    // 3. Go (`go.mod`)
    const goModPath = path.join(absDir, "go.mod");
    if (fs.existsSync(goModPath)) {
      const { replacePaths, requiredModules } = extractGoModDeps(goModPath);
      for (const relPath of replacePaths) {
        const provider = resolveEnvByRelativePath(envByDir, consumer.dir, relPath);
        if (provider) {
          addEdge(
            provider,
            consumer,
            "go.mod",
            `${consumer.name} replaces local module ${relPath}`,
          );
        }
      }
      for (const modName of requiredModules) {
        const provider = goEnvByModule.get(modName);
        if (provider) {
          addEdge(
            provider,
            consumer,
            "go.mod",
            `${consumer.name} requires ${modName}`,
          );
        }
      }
    }

    // 4. Python (`pyproject.toml`)
    const pyprojectPath = path.join(absDir, "pyproject.toml");
    if (fs.existsSync(pyprojectPath)) {
      for (const relPath of extractPyprojectLocalDepPaths(pyprojectPath)) {
        const provider = resolveEnvByRelativePath(envByDir, consumer.dir, relPath);
        if (provider) {
          addEdge(
            provider,
            consumer,
            "pyproject.toml",
            `${consumer.name} references local package ${relPath}`,
          );
        }
      }
    }
  }

  const result = new Map<string, InferredAffect[]>();
  for (const [providerDir, consumersMap] of edges.entries()) {
    const sorted = Array.from(consumersMap.values()).sort((a, b) =>
      a.targetDir.localeCompare(b.targetDir),
    );
    result.set(providerDir, sorted);
  }
  return result;
}

function resolveEnvByRelativePath(
  envByDir: ReadonlyMap<string, DiscoveredEnvironment>,
  fromDir: string,
  relPath: string,
): DiscoveredEnvironment | null {
  if (!relPath || path.isAbsolute(relPath)) {
    return null;
  }
  try {
    const normalized = anchorToManifestDir(fromDir, relPath);
    return envByDir.get(normalized) ?? null;
  } catch {
    return null;
  }
}

function readPackageJson(
  filePath: string,
): { name?: string; deps: Array<{ depName: string; spec: string }> } | null {
  try {
    const content = fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, "");
    const raw = JSON.parse(content) as Record<string, unknown>;
    const name =
      typeof raw.name === "string" && raw.name.trim() !== "" ? raw.name.trim() : undefined;
    const deps: Array<{ depName: string; spec: string }> = [];

    for (const section of [
      "dependencies",
      "devDependencies",
      "peerDependencies",
      "optionalDependencies",
    ]) {
      const block = raw[section];
      if (typeof block !== "object" || block === null || Array.isArray(block)) {
        continue;
      }
      for (const [depName, spec] of Object.entries(block as Record<string, unknown>)) {
        if (typeof spec === "string") {
          deps.push({ depName, spec });
        }
      }
    }

    return name ? { name, deps } : { deps };
  } catch {
    return null;
  }
}

function extractCargoLocalDepPaths(cargoPath: string): string[] {
  let content: string;
  try {
    content = fs.readFileSync(cargoPath, "utf8");
  } catch {
    return [];
  }

  const paths = new Set<string>();
  let inDepSection = false;

  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, "").trim();
    if (!line) continue;

    if (line.startsWith("[")) {
      inDepSection =
        /^\[(?:(?:workspace|dev|build)\.)?dependencies(?:\.[^\]]+)?\]$/i.test(line) ||
        /^\[target\.[^\]]+\.(?:dev-|build-)?dependencies(?:\.[^\]]+)?\]$/i.test(line);
      continue;
    }

    if (!inDepSection) continue;

    const match = /\bpath\s*=\s*["']([^"']+)["']/.exec(line);
    if (match?.[1]) {
      paths.add(match[1].trim());
    }
  }

  return Array.from(paths);
}

function readGoModuleName(goModPath: string): string | null {
  try {
    const content = fs.readFileSync(goModPath, "utf8");
    const match = /^\s*module\s+(\S+)/m.exec(content);
    return match?.[1]?.trim() ?? null;
  } catch {
    return null;
  }
}

function extractGoModDeps(goModPath: string): {
  replacePaths: string[];
  requiredModules: string[];
} {
  let content: string;
  try {
    content = fs.readFileSync(goModPath, "utf8");
  } catch {
    return { replacePaths: [], requiredModules: [] };
  }

  const replacePaths = new Set<string>();
  const requiredModules = new Set<string>();
  let block: "none" | "require" | "replace" = "none";

  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.replace(/\/\/.*$/, "").trim();
    if (!line) continue;

    if (block !== "none") {
      if (line === ")") {
        block = "none";
        continue;
      }
      if (block === "replace") {
        const rep = /=>\s*(\S+)/.exec(line);
        if (rep?.[1] && (rep[1].startsWith(".") || rep[1].startsWith(".."))) {
          replacePaths.add(rep[1]);
        }
      } else if (block === "require") {
        const req = /^(\S+)\s+\S+/.exec(line);
        if (req?.[1]) {
          requiredModules.add(req[1]);
        }
      }
      continue;
    }

    if (/^replace\s*\($/.test(line)) {
      block = "replace";
      continue;
    }
    if (/^require\s*\($/.test(line)) {
      block = "require";
      continue;
    }

    if (line.startsWith("replace ")) {
      const rep = /=>\s*(\S+)/.exec(line);
      if (rep?.[1] && (rep[1].startsWith(".") || rep[1].startsWith(".."))) {
        replacePaths.add(rep[1]);
      }
      continue;
    }

    if (line.startsWith("require ")) {
      const req = /^require\s+(\S+)\s+\S+/.exec(line);
      if (req?.[1]) {
        requiredModules.add(req[1]);
      }
    }
  }

  return {
    replacePaths: Array.from(replacePaths),
    requiredModules: Array.from(requiredModules),
  };
}

function extractPyprojectLocalDepPaths(pyprojectPath: string): string[] {
  let content: string;
  try {
    content = fs.readFileSync(pyprojectPath, "utf8");
  } catch {
    return [];
  }

  const paths = new Set<string>();
  let inDepSection = false;

  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, "").trim();
    if (!line) continue;

    if (line.startsWith("[")) {
      inDepSection =
        /^\[project\]$/i.test(line) ||
        /^\[tool\.(?:poetry|uv|pdm|hatch)\.(?:dependencies|dev-dependencies|sources)(?:\.[^\]]+)?\]$/i.test(
          line,
        );
      continue;
    }

    if (!inDepSection) continue;

    // Match `{ path = "../../packages/common" }` (Poetry / uv / PDM)
    const pathMatch = /\bpath\s*=\s*["']([^"']+)["']/.exec(line);
    if (pathMatch?.[1] && (pathMatch[1].startsWith(".") || pathMatch[1].startsWith(".."))) {
      paths.add(pathMatch[1].trim());
    }

    // Match PEP 508 local file URL: `"common @ file:///${PROJECT_ROOT}/../common"` or `file:../../common`
    const fileUrlMatch = /@\s*file:(?:\/\/\/\$\{PROJECT_ROOT\}\/)?(\.\.?\/[^"'\s,]+)/.exec(line);
    if (fileUrlMatch?.[1]) {
      paths.add(fileUrlMatch[1].trim());
    }
  }

  return Array.from(paths);
}
