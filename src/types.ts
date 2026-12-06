export const MANIFEST_FILENAME = ".microharness.json";

export type CheckProfile = "fast" | "full";

/**
 * Object form for a check command supporting file-glob filtering (`match`).
 */
export interface CheckObjectConfig {
  cmd: string;
  match?: string | string[];
}

/**
 * Raw check entry in `.microharness.json`.
 * Setting a check to `null` explicitly disables an inherited check of the same name.
 */
export type CheckDefinition = string | CheckObjectConfig | null;

/**
 * Named check definitions within a profile in raw `.microharness.json`.
 */
export type ProfileChecks = Record<string, CheckDefinition>;

export interface ManifestChecks {
  fast?: ProfileChecks;
  full?: ProfileChecks;
}

/**
 * Raw JSON structure stored in `.microharness.json`.
 */
export interface MicroHarnessManifest {
  /** Human-readable environment identifier (defaults to relative dir or "root"). */
  name?: string;
  /** Path(s) to prose instruction files (e.g. "./AGENTS.md"), relative to manifest dir. */
  instructions?: string | string[];
  /** Working directory for checks, relative to manifest dir (defaults to "."). */
  cwd?: string;
  /** Paths to other environments affected when files in this environment change. */
  affects?: string[];
  /** Profile-scoped named check commands. */
  checks?: ManifestChecks;
  /** Glob patterns of protected paths, relative to manifest dir (strictly monotonic). */
  denyPaths?: string[];
}

/**
 * Normalized check definition stored on a discovered environment.
 */
export interface DiscoveredCheck {
  command: string;
  /** Repo-relative POSIX glob patterns anchored to the declaring manifest's directory. */
  match: string[];
}

export type DiscoveredProfileChecks = Record<string, DiscoveredCheck | null>;

/**
 * A parsed, validated, and path-normalized environment discovered in a repository.
 */
export interface DiscoveredEnvironment {
  /** Normalized name of the environment. */
  name: string;
  /** Repo-relative POSIX directory path ("" for repository root). */
  dir: string;
  /** Absolute path to the `.microharness.json` file. */
  manifestPath: string;
  /** Repo-relative POSIX path to the `.microharness.json` file. */
  manifestRelPath: string;
  /** Repo-relative POSIX working directory for executing checks. */
  cwd: string;
  /** Repo-relative POSIX paths to instruction files. */
  instructions: string[];
  /** Repo-relative POSIX directories affected by changes in this environment. */
  affects: string[];
  /** Path-normalized check definitions declared by this manifest. */
  checks: {
    fast: DiscoveredProfileChecks;
    full: DiscoveredProfileChecks;
  };
  /** Repo-relative POSIX glob patterns anchored to this manifest's directory. */
  denyPaths: DenyRule[];
}

export interface DenyRule {
  /** Original pattern as written in the manifest. */
  rawPattern: string;
  /** Repo-relative POSIX pattern anchored to the declaring manifest's directory. */
  pattern: string;
  /** Repo-relative path to the manifest that declared this rule. */
  sourceManifest: string;
  /** Name of the environment that declared this rule. */
  sourceEnv: string;
}

export interface ResolvedCheck {
  name: string;
  profile: CheckProfile;
  command: string;
  /** Repo-relative POSIX glob patterns; empty means all files in scope match. */
  match: string[];
  /** Repo-relative POSIX cwd of the environment that owns this check. */
  cwd: string;
  sourceEnv: string;
  sourceManifest: string;
}

export interface ResolvedInstruction {
  /** Repo-relative POSIX path to the instruction file. */
  path: string;
  /** Whether the file currently exists on disk. */
  exists: boolean;
  sourceEnv: string;
  sourceManifest: string;
}

export interface DiscoveryError {
  manifestPath: string;
  manifestRelPath: string;
  errors: string[];
}

export interface DiscoveryResult {
  repoRoot: string;
  environments: DiscoveredEnvironment[];
  errors: DiscoveryError[];
}

/**
 * Fully resolved environment chain for a single target path inside a repository.
 */
export interface ResolvedPathContext {
  repoRoot: string;
  /** Repo-relative POSIX path being resolved. */
  targetPath: string;
  /** Ordered inheritance chain from root-most to leaf-most environment. */
  chain: DiscoveredEnvironment[];
  /** Nearest matching environment, or null if none match. */
  primaryEnv: DiscoveredEnvironment | null;
  /** Effective working directory (from primaryEnv, or "" for repo root). */
  cwd: string;
  /** Ordered, deduplicated instruction files along the chain. */
  instructions: ResolvedInstruction[];
  /** Effective checks after keyed merge (with child overrides and `null` removals). */
  checks: {
    fast: ResolvedCheck[];
    full: ResolvedCheck[];
  };
  /** Monotonically accumulated deny rules from root to leaf. */
  denyPaths: DenyRule[];
  /** Deny rules that match `targetPath` directly. */
  matchedDenyRules: DenyRule[];
  /** Whether `targetPath` is blocked by any deny rule. */
  denied: boolean;
  /** Deduplicated affected environment directories (transitively resolved with cycle protection). */
  affects: string[];
}

export interface TraceEvent {
  timestamp: string;
  sessionId?: string;
  event: "discover" | "explain" | "guard" | "check";
  payload: Record<string, unknown>;
}
