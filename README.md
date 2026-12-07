<p align="left">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/aElDi/microharness/main/assets/logo-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/aElDi/microharness/main/assets/logo-light.svg" />
    <img alt="microharness" src="https://raw.githubusercontent.com/aElDi/microharness/main/assets/logo-light.svg" height="44" />
  </picture>
</p>

Path-scoped rules, checks, and write guards for AI coding agents inside a single repository. Works with **OpenCode**, **Codex CLI**, and **Grok CLI**. Zero runtime dependencies.

Nested `AGENTS.md` files are advisory text. Models skip them, run checks from the wrong directory, or edit files they were told not to touch. MicroHarness places a small `.microharness.json` next to `AGENTS.md` and enforces those boundaries through native agent hooks and a standalone CLI.

## Install

Requires Node.js 20 or newer.

```bash
npm install -g @a3ldi/microharness
```

Generate draft manifests for an existing repo and wire up your agent:

```bash
microharness scaffold --dry-run
microharness scaffold
microharness init --agent opencode --trace .microharness-trace.jsonl
```

Supported `--agent` targets: `opencode`, `codex`, `grok`.

## What it looks like

Inspect everything that applies to a file path:

```text
$ microharness explain services/api/src/auth.py --root examples/monorepo
Target: services/api/src/auth.py
Status: ALLOWED (primary: api-service)
Effective cwd: services/api

Inheritance chain (root -> leaf):
  1. monorepo-root  <-- .microharness.json
  2. api-service    <-- services/api/.microharness.json

Instructions:
  - AGENTS.md [ok] (from monorepo-root)
  - services/api/AGENTS.md [ok] (from api-service)

Checks (fast):
  - lint: ruff check {{file}}  [cwd: services/api, from api-service, match: services/api/**/*.py (matched)]

Checks (full):
  - secrets: gitleaks detect --no-git  [cwd: ., from monorepo-root]
  - lint: ruff check .  [cwd: services/api, from api-service, match: services/api/**/*.py (matched)]
  - test: pytest -q  [cwd: services/api, from api-service]

Deny rules (monotonic):
  - .env* (from monorepo-root)
  - infra/prod/** (from monorepo-root)
  - services/api/migrations/applied/** (from api-service)
```

When an agent tries to edit a protected path, the hook stops it before the file is modified. Captured from live runs on Codex CLI `0.172.0` and OpenCode `2.2.7`:

```text
# Codex CLI (apply_patch)
hook: PreToolUse Blocked
Command blocked by PreToolUse hook: [MicroHarness] BLOCKED (1 violation):
  - services/api/migrations/applied/001.sql matched: services/api/migrations/applied/** (api-service)

# OpenCode v2 (edit)
✗ Edit services/api/migrations/applied/001.sql failed
Error: [MicroHarness] BLOCKED (1 violation):
  - services/api/migrations/applied/001.sql matched: services/api/migrations/applied/** (api-service)
```

Run checks for changed files and transitively affected packages:

```bash
microharness check --changed --profile full
microharness guard --diff
microharness trace .microharness-trace.jsonl
```

## Manifest (`.microharness.json`)

Human instructions stay in `AGENTS.md`. `.microharness.json` holds only commands, paths, and constraints. A JSON Schema is shipped in [`microharness.schema.json`](./microharness.schema.json).

```json
{
  "$schema": "./microharness.schema.json",
  "name": "api-service",
  "instructions": "./AGENTS.md",
  "affects": ["../../apps/web"],
  "checks": {
    "fast": {
      "format": null,
      "lint": {
        "cmd": "ruff check {{file}}",
        "match": ["**/*.py"]
      }
    },
    "full": {
      "lint": { "cmd": "ruff check .", "match": ["**/*.py"] },
      "test": "pytest -q"
    }
  },
  "denyPaths": ["migrations/applied/**"]
}
```

### Inheritance rules

- `denyPaths` is strictly monotonic. Child manifests can add patterns, never remove parent ones. Patterns are anchored to the manifest directory.
- `checks` merges by check name inside each profile (`fast` and `full`). Child keys override parent keys. Setting a key to `null` disables an inherited check. Optional `match` globs skip files that do not match (for example, editing `README.md` will not trigger `ruff`).
- `instructions` accumulates from root to leaf, deduplicated and injected once per session via state stored in `os.tmpdir()`.
- `affects` combines manual entries with reverse workspace dependencies inferred automatically from `package.json`, `Cargo.toml`, `go.mod`, and `pyproject.toml`. Set `"autoAffects": false` to opt out.
- `ignore` (and a root `.microharnessignore` file) skips fixture or demo subtrees in `discover` and `scaffold`.

## Agent adapters

| Agent | File | Hook mechanism |
| --- | --- | --- |
| OpenCode v2 | `.opencode/plugins/microharness.js` | Native `{ id, setup }` plugin (`ctx.tool.hook` + `ctx.session.instructions.entry.put`) |
| Codex CLI | `.codex/hooks.json` | `PreToolUse` (including `apply_patch`), `PostToolUse`, `Stop` |
| Grok CLI | `.grok/hooks/microharness.json` | `PreToolUse`, `PostToolUse`, `Stop` |

Re-running `microharness init --agent <name>` updates MicroHarness entries in place without removing your existing hooks.

## Commands

```text
microharness discover [--root <dir>] [--json]
microharness explain <path> [--root <dir>] [--json]
microharness guard <path> [--root <dir>] [--trace <file>] [--json]
microharness guard --diff [--root <dir>] [--trace <file>] [--json]
microharness check --changed [--profile <fast|full>] [--dry-run] [--trace <file>] [--json]
microharness check <path...> [--profile <fast|full>] [--dry-run] [--trace <file>] [--json]
microharness trace [<file>] [--root <dir>] [--session <id>] [--json]
microharness scaffold [--dry-run] [--force] [--root <dir>] [--json]
microharness init --agent <opencode|codex|grok> [--cmd <prefix>] [--trace <file>] [--root <dir>]
microharness hook <opencode|codex|grok> <pre-tool|post-tool|stop> [--trace <file>] [--root <dir>]
```

## Boundaries

- One root agent per task. MicroHarness does not spawn per-folder subagents.
- Not a build system or cache. In repos that already use Nx or Turborepo, point `checks` at your existing `nx` or `turbo` commands.
- Not an OS sandbox. Pre-edit hooks guard controlled tool calls, and `guard --diff` catches accidental edits made through shell commands after the fact, but it does not isolate hostile shell execution.

## License

[MIT](./LICENSE)
