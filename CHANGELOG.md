# Changelog

All notable changes to **MicroHarness** will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.1.1] - 2026-12-07

### Added
- Adaptive light/dark architectural SVG hero banners (`assets/banner-light.svg`, `assets/banner-dark.svg`) and redesigned README layout for GitHub and npm.

### Fixed
- Canonicalize symlinked repository paths (`canonicalizePath`) so macOS `/var` -> `/private/var` temp directories resolve consistently across `discover`, `guard`, `git`, and session state.
- Normalized `package.json` `bin` target (`dist/cli.js`) and published under `@a3ldi/microharness`.

## [0.1.0] - 2026-12-07

### Added
- **Manifest Discovery & Validation (`discover`)**: deterministic root-to-leaf scanning of `.microharness.json`, strict zero-dependency schema validation, UTF-8 BOM resilience, `.microharnessignore` and manifest `ignore` rules, plus JSON Schema (`microharness.schema.json`).
- **Path-Scoped Resolution (`explain`)**: deterministic root-to-leaf inheritance with strictly monotonic `denyPaths`, profile-scoped keyed check merging (`fast` / `full`, `null` opt-out, file `match` globs), deduplicated `instructions`, and transitive `affects`.
- **Automatic Polyglot Dependency Graph**: zero-config reverse dependency inference across `package.json` (`workspace:*`, `file:`, `link:`), `Cargo.toml`, `go.mod`, and `pyproject.toml` (with `autoAffects: false` opt-out).
- **Deterministic Guards (`guard`, `guard --diff`)**: pre-edit path blocking plus post-hoc `git status --porcelain=v1 -z -uall` verification to catch accidental shell/bash edits and renames.
- **Scoped Check Runner (`check`)**: `--changed` and explicit path execution with `fast`/`full` profiles, `{{file}}`/`{{files}}` cwd-relative expansion, `--dry-run`, and JSONL trace output.
- **Session Trace Viewer (`trace`)**: human-readable and `--json` summaries of active environments, injected `AGENTS.md` files, guard blocks, and check timings.
- **Auto-Scaffolding (`scaffold`)**: detects `package.json`, `pyproject.toml`, `Cargo.toml`, `go.mod`, `Makefile`, and `AGENTS.md` to generate valid `.microharness.json` drafts.
- **Native Agent Adapters (`init`, `hook`)**:
  - **OpenCode v2**: native `.opencode/plugins/microharness.js` (`{ id, setup }`, `ctx.tool.hook`, `ctx.session.instructions.entry.put`), live-verified on OpenCode `v2.2.7`.
  - **OpenAI Codex CLI**: idempotent `.codex/hooks.json` with `apply_patch` `tool_input.command` parsing and structured JSON `permissionDecision: "deny"`, live-verified on Codex `v0.172.0`.
  - **Grok CLI**: dedicated `.grok/hooks/microharness.json` with `PreToolUse`, `PostToolUse`, and `Stop` hooks.
