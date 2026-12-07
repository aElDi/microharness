import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import { initCodexAdapter } from "../src/adapters/codex.ts";
import { initGrokAdapter } from "../src/adapters/grok.ts";
import { extractTargetPaths, handleAgentHook } from "../src/adapters/hook-engine.ts";
import { initOpenCodeAdapter } from "../src/adapters/opencode.ts";
import { getSessionStatePath } from "../src/state.ts";

function makeTempRepo(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "mh-adapters-"));
}

function writeFile(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, "utf8");
}

describe("OpenCode, Codex, and Grok adapters", () => {
  const tempDirs: string[] = [];
  const statePaths: string[] = [];

  after(() => {
    for (const dir of tempDirs) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    for (const st of statePaths) {
      fs.rmSync(st, { force: true });
    }
  });

  it("OpenCode: generates valid v2 plugin, blocks denyPaths, injects AGENTS.md once, and runs post-tool fast checks", async () => {
    const repo = makeTempRepo();
    tempDirs.push(repo);

    writeFile(path.join(repo, "AGENTS.md"), "OpenCode root instructions.");
    writeFile(path.join(repo, "services/api/AGENTS.md"), "OpenCode API instructions.");
    writeFile(
      path.join(repo, ".microharness.json"),
      JSON.stringify({ name: "root", instructions: "./AGENTS.md" }),
    );
    writeFile(
      path.join(repo, "services/api/.microharness.json"),
      JSON.stringify({
        name: "api",
        instructions: "./AGENTS.md",
        denyPaths: ["migrations/applied/**"],
        checks: {
          fast: {
            lint: {
              cmd: 'node -e "console.error(\'lint-boom\'); process.exit(1)"',
              match: ["**/*.py"],
            },
          },
        },
      }),
    );

    const cliPath = path.resolve("src/cli.ts");
    const sessionId = `ses_opencode_${Date.now()}`;
    statePaths.push(getSessionStatePath(repo, sessionId));

    const first = initOpenCodeAdapter(repo, {
      commandPrefix: `node ${JSON.stringify(cliPath)}`,
      traceFile: ".microharness-trace.jsonl",
    });
    assert.equal(first.created, true);
    assert.equal(fs.existsSync(first.pluginPath), true);

    // Re-running init updates cleanly
    const second = initOpenCodeAdapter(repo, {
      commandPrefix: `node ${JSON.stringify(cliPath)}`,
      traceFile: ".microharness-trace.jsonl",
    });
    assert.equal(second.created, false);

    // Dynamically import generated OpenCode v2 plugin definition and run setup(ctx)
    const mod = (await import(`${pathToFileURL(second.pluginPath).href}?t=${Date.now()}`)) as {
      default: {
        id: string;
        setup: (ctx: Record<string, unknown>) => Promise<void>;
      };
    };
    assert.equal(mod.default.id, "microharness");
    assert.equal(typeof mod.default.setup, "function");

    const registeredHooks: Record<string, (event: Record<string, unknown>) => Promise<void>> = {};
    const injectedEntries: Array<{ sessionID: string; key: string; value: string }> = [];

    await mod.default.setup({
      location: { directory: repo },
      tool: {
        hook: async (name: string, fn: (event: Record<string, unknown>) => Promise<void>) => {
          registeredHooks[name] = fn;
        },
      },
      session: {
        instructions: {
          entry: {
            put: async (entry: { sessionID: string; key: string; value: string }) => {
              injectedEntries.push(entry);
            },
          },
        },
      },
    });

    const beforeHook = registeredHooks["execute.before"]!;
    const afterHook = registeredHooks["execute.after"]!;
    assert.equal(typeof beforeHook, "function");
    assert.equal(typeof afterHook, "function");

    // 1. Writing to denied path throws in execute.before
    await assert.rejects(
      () =>
        beforeHook({
          tool: "edit",
          sessionID: sessionId,
          callID: "c1",
          args: { filePath: "services/api/migrations/applied/001.sql" },
        }),
      /BLOCKED/,
    );

    // 2. First read injects AGENTS.md via OpenCode v2 session.instructions.entry.put
    const readEvent1 = {
      tool: "read",
      sessionID: sessionId,
      callID: "c2",
      args: { filePath: "services/api/src/user.py" },
      output: "file contents line 1",
    };
    await beforeHook(readEvent1);
    await afterHook(readEvent1);
    assert.equal(injectedEntries.length, 1);
    assert.match(injectedEntries[0]?.value ?? "", /OpenCode root instructions/);
    assert.match(injectedEntries[0]?.value ?? "", /OpenCode API instructions/);

    // 3. Second read in same session does NOT duplicate AGENTS.md
    const readEvent2 = {
      tool: "read",
      sessionID: sessionId,
      callID: "c3",
      args: { filePath: "services/api/src/other.py" },
      output: "other file",
    };
    await beforeHook(readEvent2);
    await afterHook(readEvent2);
    assert.equal(injectedEntries.length, 1);
    assert.equal(readEvent2.output, "other file");

    // 4. Edit to README.md skips python fast check (`match: ["**/*.py"]`)
    const mdEditEvent = {
      tool: "edit",
      sessionID: sessionId,
      callID: "c4",
      args: { filePath: "services/api/README.md" },
      output: "updated readme",
    };
    await beforeHook(mdEditEvent);
    await afterHook(mdEditEvent);
    assert.equal(mdEditEvent.output, "updated readme");

    // 5. Edit to .py file runs fast check in execute.after (even if args are omitted from `after`)
    await beforeHook({
      tool: "edit",
      sessionID: sessionId,
      callID: "c5",
      args: { filePath: "services/api/src/user.py" },
    });
    const pyAfterEvent = {
      tool: "edit",
      sessionID: sessionId,
      callID: "c5",
      output: "edited user.py",
    };
    await afterHook(pyAfterEvent);
    assert.match(pyAfterEvent.output, /fast check failed/);
    assert.match(pyAfterEvent.output, /lint-boom/);
  });

  it("Codex: idempotently merges .codex/hooks.json and blocks apply_patch writes to denyPaths", () => {
    const repo = makeTempRepo();
    tempDirs.push(repo);

    writeFile(
      path.join(repo, ".codex/hooks.json"),
      JSON.stringify(
        {
          hooks: {
            PreToolUse: [
              {
                matcher: "Bash",
                hooks: [{ type: "command", command: "echo existing-codex-hook" }],
              },
            ],
          },
        },
        null,
        2,
      ),
    );

    const first = initCodexAdapter(repo, { traceFile: ".microharness-trace.jsonl" });
    assert.equal(first.created, false);
    assert.deepEqual(first.added, ["PreToolUse", "PostToolUse", "Stop"]);

    const second = initCodexAdapter(repo);
    assert.deepEqual(second.added, []);
    assert.deepEqual(second.updated, ["PreToolUse", "PostToolUse", "Stop"]);

    const hooksJson = JSON.parse(
      fs.readFileSync(path.join(repo, ".codex/hooks.json"), "utf8"),
    ) as { hooks: Record<string, unknown[]> };
    assert.equal(hooksJson.hooks.PreToolUse?.length, 2);
    assert.equal(hooksJson.hooks.PostToolUse?.length, 1);
    assert.equal(hooksJson.hooks.Stop?.length, 1);

    // Verify apply_patch path extraction and pre-tool blocking
    writeFile(
      path.join(repo, "services/api/.microharness.json"),
      JSON.stringify({
        name: "api",
        denyPaths: ["migrations/applied/**"],
      }),
    );

    const patchBody = [
      "*** Begin Patch",
      "*** Update File: services/api/src/user.py",
      "@@ -1 +1 @@",
      "-a",
      "+b",
      "*** Update File: services/api/migrations/applied/001.sql",
      "@@ -1 +1 @@",
      "-DROP TABLE x;",
      "+-- edited",
      "*** End Patch",
    ].join("\n");

    assert.deepEqual(extractTargetPaths({ command: patchBody }), [
      "services/api/src/user.py",
      "services/api/migrations/applied/001.sql",
    ]);
    assert.deepEqual(extractTargetPaths({ input: patchBody }), [
      "services/api/src/user.py",
      "services/api/migrations/applied/001.sql",
    ]);

    const res = handleAgentHook(
      "pre-tool",
      {
        session_id: "codex-test",
        tool_name: "apply_patch",
        tool_input: { command: patchBody },
      },
      { agent: "codex", repoRoot: repo },
    );
    assert.equal(res.exitCode, 0);
    assert.ok(res.stdout);
    const denyOut = JSON.parse(res.stdout) as {
      hookSpecificOutput: { permissionDecision: string; permissionDecisionReason: string };
    };
    assert.equal(denyOut.hookSpecificOutput.permissionDecision, "deny");
    assert.match(denyOut.hookSpecificOutput.permissionDecisionReason, /001\.sql/);
  });

  it("Grok: creates .grok/hooks/microharness.json, deduplicates AGENTS.md per session, and fails fast checks", () => {
    const repo = makeTempRepo();
    tempDirs.push(repo);

    const init = initGrokAdapter(repo, { traceFile: ".microharness-trace.jsonl" });
    assert.equal(init.created, true);
    assert.deepEqual(init.events, ["PreToolUse", "PostToolUse", "Stop"]);
    assert.equal(fs.existsSync(init.hooksPath), true);

    writeFile(path.join(repo, "AGENTS.md"), "Root Grok instructions.");
    writeFile(path.join(repo, "services/api/AGENTS.md"), "API Grok instructions.");
    writeFile(
      path.join(repo, ".microharness.json"),
      JSON.stringify({ name: "root", instructions: "./AGENTS.md" }),
    );
    writeFile(
      path.join(repo, "services/api/.microharness.json"),
      JSON.stringify({
        name: "api",
        instructions: "./AGENTS.md",
        checks: {
          fast: {
            lint: 'node -e "process.exit(1)"',
          },
        },
      }),
    );

    const sessionId = `grok-sess-${Date.now()}`;
    statePaths.push(getSessionStatePath(repo, sessionId));
    const traceFile = path.join(repo, "trace.jsonl");

    // First read injects root + api AGENTS.md
    const read1 = handleAgentHook(
      "pre-tool",
      {
        session_id: sessionId,
        tool_name: "Read",
        tool_input: { path: "services/api/src/app.py" },
      },
      { agent: "grok", repoRoot: repo, traceFile },
    );
    assert.equal(read1.exitCode, 0);
    assert.ok(read1.stdout);
    const parsed = JSON.parse(read1.stdout) as { additionalContext: string };
    assert.match(parsed.additionalContext, /Root Grok instructions/);
    assert.match(parsed.additionalContext, /API Grok instructions/);

    // Second read in the same session does not duplicate instructions
    const read2 = handleAgentHook(
      "pre-tool",
      {
        session_id: sessionId,
        tool_name: "Read",
        tool_input: { path: "services/api/src/other.py" },
      },
      { agent: "grok", repoRoot: repo, traceFile },
    );
    assert.equal(read2.exitCode, 0);
    assert.equal(read2.stdout, undefined);

    // Post-tool runs fast check on edited file and returns structured block JSON
    const postEdit = handleAgentHook(
      "post-tool",
      {
        session_id: sessionId,
        tool_name: "str_replace_editor",
        tool_input: { path: "services/api/src/app.py" },
      },
      { agent: "grok", repoRoot: repo, traceFile },
    );
    assert.equal(postEdit.exitCode, 0);
    assert.ok(postEdit.stdout);
    const postOut = JSON.parse(postEdit.stdout) as { decision: string; reason: string };
    assert.equal(postOut.decision, "block");
    assert.match(postOut.reason, /fast check failed/);
  });
});
