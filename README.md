# MicroHarness

Lightweight, deterministic path-scoped environment management for AI coding agents (**OpenCode**, **Codex CLI**, **Grok CLI**) inside a single repository.

## Concept

Instead of relying solely on passive nested `AGENTS.md` files or spawning separate subagents per folder, MicroHarness pairs human prose (`AGENTS.md`) with compact machine-readable `.microharness.json` manifests:

```json
{
  "name": "api-service",
  "instructions": "./AGENTS.md",
  "affects": ["../../apps/web"],
  "checks": {
    "fast": {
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

### Inheritance Rules (v1)

- **`denyPaths` (strictly monotonic):** child manifests can only add restrictions, never remove parent restrictions. Patterns are anchored to the declaring manifest's directory.
- **`checks` (profile-scoped keyed merge + `match`):** within `fast` and `full`, child check names override parent check names; distinct names merge; setting a check to `null` disables an inherited check. Checks can be a command string or `{ "cmd": "...", "match": ["**/*.py"] }` to avoid running language linters on unrelated files like `README.md`.
- **`instructions`:** accumulated in root-to-leaf order and deduplicated (plus once-per-session injection via `os.tmpdir()` session state).
- **`affects`:** resolved transitively with cycle protection so edits to shared packages trigger downstream environment checks.

## CLI Usage

Requires Node.js >= 22.18 (runs TypeScript natively with zero runtime dependencies, or build `dist/` with `npm run build`).

```bash
# Auto-generate draft .microharness.json manifests from package.json, pyproject.toml, Cargo.toml, go.mod, Makefile, AGENTS.md
microharness scaffold --dry-run
microharness scaffold

# Discover and validate all .microharness.json files
microharness discover --root examples/monorepo

# Inspect full inheritance chain for any path
node src/cli.ts explain services/api/src/auth.py --root examples/monorepo

# Guard a single path or all git-changed paths (exit code 2 on denial)
node src/cli.ts guard services/api/migrations/applied/001.sql --root examples/monorepo
node src/cli.ts guard --diff

# Plan or run profile-scoped checks (fast | full) for changed or explicit files
node src/cli.ts check packages/shared/user.ts --profile full --dry-run --root examples/monorepo
node src/cli.ts check --changed --profile full --trace .microharness-trace.jsonl

# Inspect JSONL session trace summary
node src/cli.ts trace .microharness-trace.jsonl

# Install native agent hooks/plugins idempotently
node src/cli.ts init --agent opencode --trace .microharness-trace.jsonl
node src/cli.ts init --agent codex --trace .microharness-trace.jsonl
node src/cli.ts init --agent grok --trace .microharness-trace.jsonl

# Typecheck, build dist/, and run unit tests
npm run typecheck
npm run build
npm test
```

## Supported Agent Adapters

| Agent | Generated File | Mechanism |
| --- | --- | --- |
| **OpenCode** | `.opencode/plugins/microharness.js` | Native v2 plugin (`{ id, setup }` via `ctx.tool.hook` + `session.instructions`) |
| **Codex CLI** | `.codex/hooks.json` | Project hooks (`PreToolUse` incl. `apply_patch`, `PostToolUse`, `Stop`) |
| **Grok CLI** | `.grok/hooks/microharness.json` | Project hook file (`PreToolUse`, `PostToolUse`, `Stop`) |

## Example Monorepo

Try the included sample monorepo in `examples/monorepo/` (`root`, `packages/shared`, `services/api`, `apps/web`) to see `discover`, `explain`, `guard`, and `check --dry-run` in action.
