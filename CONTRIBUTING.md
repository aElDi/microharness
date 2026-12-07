# Contributing to MicroHarness

Contributions, bug reports, and new agent adapters are welcome.

## Design Principles

1. **Zero runtime dependencies** — keep the CLI fast, portable, and self-contained on Node.js built-ins.
2. **Deterministic over magical** — every resolved rule, check, and inferred dependency must be inspectable via `microharness explain` and `microharness trace`.
3. **One root agent, path-scoped environments** — avoid spawning per-folder subagents.
4. **Honest security boundaries** — document guardrails clearly; do not claim OS-level sandboxing for arbitrary shell commands.

## Development

```bash
npm install
npm run typecheck
npm run build
npm test
```

Run the CLI directly from TypeScript on Node 22.18+:

```bash
node src/cli.ts discover --root examples/monorepo
```

## Pull Requests

- Keep changes focused and add unit tests in `test/`.
- Ensure `npm run typecheck`, `npm run build`, and `npm test` pass cleanly before opening a PR.
