import type {
  CheckObjectConfig,
  CheckProfile,
  ManifestChecks,
  MicroHarnessManifest,
  ProfileChecks,
} from "./types.ts";

const ALLOWED_TOP_LEVEL_KEYS = new Set([
  "$schema",
  "name",
  "instructions",
  "cwd",
  "affects",
  "autoAffects",
  "ignore",
  "checks",
  "denyPaths",
]);

const ALLOWED_PROFILES = new Set<CheckProfile>(["fast", "full"]);
const ALLOWED_CHECK_OBJECT_KEYS = new Set(["cmd", "match"]);

export interface ValidationResult {
  valid: boolean;
  manifest?: MicroHarnessManifest;
  errors: string[];
}

export function validateManifest(raw: unknown): ValidationResult {
  const errors: string[] = [];

  if (!isPlainObject(raw)) {
    return { valid: false, errors: ["Manifest root must be a JSON object"] };
  }

  for (const key of Object.keys(raw)) {
    if (!ALLOWED_TOP_LEVEL_KEYS.has(key)) {
      errors.push(`Unknown top-level field "${key}"`);
    }
  }

  const manifest: MicroHarnessManifest = {};

  if (raw.$schema !== undefined) {
    if (typeof raw.$schema !== "string" || raw.$schema.trim() === "") {
      errors.push(`"$schema" must be a non-empty string`);
    } else {
      manifest.$schema = raw.$schema.trim();
    }
  }

  if (raw.name !== undefined) {
    if (typeof raw.name !== "string" || raw.name.trim() === "") {
      errors.push(`"name" must be a non-empty string`);
    } else {
      manifest.name = raw.name.trim();
    }
  }

  if (raw.cwd !== undefined) {
    if (typeof raw.cwd !== "string" || raw.cwd.trim() === "") {
      errors.push(`"cwd" must be a non-empty string`);
    } else {
      manifest.cwd = raw.cwd;
    }
  }

  if (raw.instructions !== undefined) {
    if (typeof raw.instructions === "string") {
      if (raw.instructions.trim() === "") {
        errors.push(`"instructions" must not be an empty string`);
      } else {
        manifest.instructions = raw.instructions;
      }
    } else if (Array.isArray(raw.instructions)) {
      if (!raw.instructions.every((item) => typeof item === "string" && item.trim() !== "")) {
        errors.push(`"instructions" array must contain only non-empty strings`);
      } else {
        manifest.instructions = raw.instructions;
      }
    } else {
      errors.push(`"instructions" must be a string or an array of strings`);
    }
  }

  if (raw.affects !== undefined) {
    if (
      !Array.isArray(raw.affects) ||
      !raw.affects.every((item) => typeof item === "string" && item.trim() !== "")
    ) {
      errors.push(`"affects" must be an array of non-empty path strings`);
    } else {
      manifest.affects = raw.affects;
    }
  }

  if (raw.autoAffects !== undefined) {
    if (typeof raw.autoAffects !== "boolean") {
      errors.push(`"autoAffects" must be a boolean`);
    } else {
      manifest.autoAffects = raw.autoAffects;
    }
  }

  if (raw.ignore !== undefined) {
    if (
      !Array.isArray(raw.ignore) ||
      !raw.ignore.every((item) => typeof item === "string" && item.trim() !== "")
    ) {
      errors.push(`"ignore" must be an array of non-empty glob strings`);
    } else {
      manifest.ignore = raw.ignore;
    }
  }

  if (raw.denyPaths !== undefined) {
    if (
      !Array.isArray(raw.denyPaths) ||
      !raw.denyPaths.every((item) => typeof item === "string" && item.trim() !== "")
    ) {
      errors.push(`"denyPaths" must be an array of non-empty glob strings`);
    } else {
      manifest.denyPaths = raw.denyPaths;
    }
  }

  if (raw.checks !== undefined) {
    if (!isPlainObject(raw.checks)) {
      errors.push(`"checks" must be an object with optional "fast" and/or "full" profiles`);
    } else {
      const checks: ManifestChecks = {};
      for (const [profileKey, profileVal] of Object.entries(raw.checks)) {
        if (!ALLOWED_PROFILES.has(profileKey as CheckProfile)) {
          errors.push(
            `Unknown checks profile "${profileKey}" (allowed: "fast", "full")`,
          );
          continue;
        }
        if (!isPlainObject(profileVal)) {
          errors.push(`"checks.${profileKey}" must be an object mapping check names to commands`);
          continue;
        }
        const parsedProfile: ProfileChecks = {};
        for (const [checkName, entry] of Object.entries(profileVal)) {
          if (checkName.trim() === "") {
            errors.push(`Check name in "checks.${profileKey}" must not be empty`);
            continue;
          }
          if (entry === null) {
            parsedProfile[checkName] = null;
            continue;
          }
          if (typeof entry === "string") {
            if (entry.trim() === "") {
              errors.push(`"checks.${profileKey}.${checkName}" must not be an empty string`);
            } else {
              parsedProfile[checkName] = entry;
            }
            continue;
          }
          if (isPlainObject(entry)) {
            const checkErrPrefix = `"checks.${profileKey}.${checkName}"`;
            let objValid = true;
            for (const objKey of Object.keys(entry)) {
              if (!ALLOWED_CHECK_OBJECT_KEYS.has(objKey)) {
                errors.push(`Unknown field "${objKey}" in ${checkErrPrefix}`);
                objValid = false;
              }
            }
            if (typeof entry.cmd !== "string" || entry.cmd.trim() === "") {
              errors.push(`${checkErrPrefix}.cmd must be a non-empty command string`);
              objValid = false;
            }
            let parsedMatch: string | string[] | undefined;
            if (entry.match !== undefined) {
              if (typeof entry.match === "string") {
                if (entry.match.trim() === "") {
                  errors.push(`${checkErrPrefix}.match must not be an empty string`);
                  objValid = false;
                } else {
                  parsedMatch = entry.match;
                }
              } else if (Array.isArray(entry.match)) {
                if (
                  entry.match.length === 0 ||
                  !entry.match.every((m) => typeof m === "string" && m.trim() !== "")
                ) {
                  errors.push(
                    `${checkErrPrefix}.match must be a non-empty array of non-empty glob strings`,
                  );
                  objValid = false;
                } else {
                  parsedMatch = entry.match;
                }
              } else {
                errors.push(`${checkErrPrefix}.match must be a string or an array of strings`);
                objValid = false;
              }
            }
            if (objValid && typeof entry.cmd === "string") {
              const checkObj: CheckObjectConfig = { cmd: entry.cmd };
              if (parsedMatch !== undefined) {
                checkObj.match = parsedMatch;
              }
              parsedProfile[checkName] = checkObj;
            }
            continue;
          }

          errors.push(
            `"checks.${profileKey}.${checkName}" must be a command string, { cmd, match? }, or null`,
          );
        }
        checks[profileKey as CheckProfile] = parsedProfile;
      }
      manifest.checks = checks;
    }
  }

  if (errors.length > 0) {
    return { valid: false, errors };
  }

  return { valid: true, manifest, errors: [] };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
