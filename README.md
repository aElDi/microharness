<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/aElDi/microharness/main/assets/banner-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/aElDi/microharness/main/assets/banner-light.svg" />
    <img alt="MicroHarness — Path-scoped rules, checks, and write guards for AI coding agents" src="https://raw.githubusercontent.com/aElDi/microharness/main/assets/banner-light.svg" width="100%" />
  </picture>
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/@a3ldi/microharness"><strong>npm</strong></a>
  &nbsp;&middot;&nbsp;
  <a href="https://github.com/aElDi/microharness/actions/workflows/ci.yml"><strong>CI</strong></a>
  &nbsp;&middot;&nbsp;
  <a href="https://github.com/aElDi/microharness/blob/main/CHANGELOG.md"><strong>Changelog</strong></a>
  &nbsp;&middot;&nbsp;
  <a href="https://github.com/aElDi/microharness/blob/main/LICENSE"><strong>MIT License</strong></a>
</p>

<p align="center">
  <a href="#quick-start">Quick Start</a>
  &nbsp;&middot;&nbsp;
  <a href="#in-action">In Action</a>
  &nbsp;&middot;&nbsp;
  <a href="#manifest">Manifest</a>
  &nbsp;&middot;&nbsp;
  <a href="#agent-adapters">Adapters</a>
  &nbsp;&middot;&nbsp;
  <a href="#cli-reference">CLI</a>
</p>

---

Nested `AGENTS.md` files are advisory text. Models skip them, run checks from the wrong working directory, or edit files they were told not to touch. **MicroHarness** places a tiny `.microharness.json` next to `AGENTS.md` and enforces those boundaries deterministically through native agent hooks and a zero-dependency CLI.

| Capability | What it enforces |
| --- | --- |
| **Monotonic write guards** | Blocks protected paths (`denyPaths`) in `PreToolUse` before disk writes, plus `guard --diff` catches accidental shell edits and renames. |
| **Scoped instructions** | Accumulates `AGENTS.md` from root to leaf and injects each file **once per session** only when the agent touches that subtree. |
| **Targeted checks** | Runs `fast` checks on edit and `full` checks on stop from each package's real `cwd`, filtered by file `match` globs. |
| **Auto workspace graph** | Infers reverse dependencies across `package.json`, `Cargo.toml`, `go.mod`, and `pyproject.toml` so downstream checks run automatically. |

## Quick Start

Requires **Node.js 20+**. Zero runtime dependencies.

```bash
npm install -g @a3ldi/microharness
```

Generate draft manifests for an existing repository and wire up your agent:

```bash
# Preview detected packages, linters, tests, and AGENTS.md files
microharness scaffold --dry-run

# Write .microharness.json manifests
microharness scaffold

# Wire up your coding agent (opencode | codex | grok)
microharness init --agent opencode --trace .microharness-trace.jsonl
```

## In Action

### Inspect resolved rules for any file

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

### Live pre-edit blocking

When an agent tries to edit a protected path, MicroHarness stops it before the file is modified. Captured from live runs on **Codex CLI `0.172.0`** and **OpenCode `2.2.7`**:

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

### Run checks & inspect session traces

```bash
microharness check --changed --profile full
microharness guard --diff
microharness trace .microharness-trace.jsonl
```

## How It Works

```text
Agent tool call (read / edit / apply_patch / bash)
  │
  ├─ PreToolUse   ──▶ Check monotonic denyPaths (block before write)
  │               ──▶ Inject root -> leaf AGENTS.md once per session
  │
  ├─ PostToolUse  ──▶ Run git diff guard (catch out-of-band shell edits)
  │               ──▶ Run matching `fast` checks in package cwd
  │
  └─ Stop         ──▶ Run final diff guard + `full` checks across
                      changed files and downstream affected packages
```

## Manifest

Human prose stays in `AGENTS.md`. `.microharness.json` holds only commands, paths, and constraints. A JSON Schema is shipped in [`microharness.schema.json`](https://github.com/aElDi/microharness/blob/main/microharness.schema.json).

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

| Field | Resolution behavior |
| --- | --- |
| `denyPaths` | **Strictly monotonic.** Child manifests can add patterns, never remove parent ones. Patterns anchor to the manifest directory. |
| `checks` | **Keyed merge per profile (`fast` / `full`).** Child keys override parent keys; `null` disables an inherited check; optional `match` globs skip unrelated files. |
| `instructions` | **Accumulated root → leaf.** Deduplicated and injected once per session via state in `os.tmpdir()`. |
| `affects` | **Explicit + auto-inferred.** Combines manual entries with reverse workspace dependencies (`package.json`, `Cargo.toml`, `go.mod`, `pyproject.toml`). Set `"autoAffects": false` to opt out. |
| `ignore` | **Discovery filter.** Skips fixture or demo subtrees in `discover` and `scaffold` (alongside root `.microharnessignore`). |

## Agent Adapters

| Agent | Generated file | Hook integration |
| --- | --- | --- |
| **OpenCode v2** | `.opencode/plugins/microharness.js` | Native `{ id, setup }` plugin (`ctx.tool.hook` + `ctx.session.instructions.entry.put`) |
| **Codex CLI** | `.codex/hooks.json` | `PreToolUse` (including `apply_patch`), `PostToolUse`, `Stop` |
| **Grok CLI** | `.grok/hooks/microharness.json` | `PreToolUse`, `PostToolUse`, `Stop` |

Re-running `microharness init --agent <name>` updates MicroHarness entries in place without touching your existing hooks.

## CLI Reference

| Command | Purpose |
| --- | --- |
| `microharness discover [--root <dir>] [--json]` | Discover and validate all `.microharness.json` manifests in the repo. |
| `microharness explain <path> [--root <dir>] [--json]` | Show inheritance chain, instructions, checks, and deny rules for a path. |
| `microharness guard <path> [--trace <file>] [--json]` | Check whether writing to `<path>` is allowed (exits non-zero if blocked). |
| `microharness guard --diff [--trace <file>] [--json]` | Verify all modified, untracked, and renamed git paths against `denyPaths`. |
| `microharness check --changed [--profile fast\|full] [--dry-run]` | Run scoped checks for changed files and transitively affected packages. |
| `microharness check <path...> [--profile fast\|full] [--dry-run]` | Run scoped checks for explicit file paths. |
| `microharness trace [<file>] [--session <id>] [--json]` | Summarize injected instructions, guard blocks, and check timings from JSONL trace. |
| `microharness scaffold [--dry-run] [--force]` | Detect repo toolchains and generate `.microharness.json` drafts. |
| `microharness init --agent <opencode\|codex\|grok> [--trace <file>]` | Install or update native hooks/plugins for the selected agent. |
| `microharness hook <agent> <pre-tool\|post-tool\|stop>` | Internal hook entrypoint invoked by generated agent adapters. |

## Design Boundaries

- **One root agent per task.** MicroHarness does not spawn per-folder subagents.
- **Not a build system or cache.** In repos already using Nx or Turborepo, point `checks` at your existing `nx` or `turbo` commands.
- **Not an OS sandbox.** Pre-edit hooks guard controlled tool calls, and `guard --diff` catches accidental shell edits after the fact, but it does not isolate hostile shell execution.

## License

[MIT](https://github.com/aElDi/microharness/blob/main/LICENSE)
