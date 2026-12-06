import fs from "node:fs";
import path from "node:path";

export interface AdapterInitOptions {
  /** CLI invocation prefix used inside generated hooks/plugins (default: "microharness"). */
  commandPrefix?: string;
  /** Optional trace file path appended via `--trace`. */
  traceFile?: string;
}

export interface OpenCodeInitResult {
  agent: "opencode";
  pluginPath: string;
  created: boolean;
  notes: string[];
}

/**
 * Generate or update the native OpenCode v2 plugin at `.opencode/plugins/microharness.js`.
 * Uses OpenCode v2's `{ id, setup(ctx) }` definition, `ctx.tool.hook("execute.before" / "execute.after")`,
 * and `ctx.session.instructions.entry.put(...)` (falling back to tool output injection).
 */
export function initOpenCodeAdapter(
  repoRoot: string,
  options: AdapterInitOptions = {},
): OpenCodeInitResult {
  const absRoot = path.resolve(repoRoot);
  const pluginPath = path.join(absRoot, ".opencode", "plugins", "microharness.js");
  const cmdPrefix = options.commandPrefix ?? "microharness";
  const traceFlag = options.traceFile ? ` --trace ${JSON.stringify(options.traceFile)}` : "";
  const created = !fs.existsSync(pluginPath);

  const pluginSource = `// Managed by MicroHarness (init --agent opencode)
// Re-running \`microharness init --agent opencode\` safely updates this file.
import { spawnSync } from "node:child_process";

const COMMAND_PREFIX = ${JSON.stringify(cmdPrefix)};
const TRACE_FLAG = ${JSON.stringify(traceFlag)};

function runMicroHarnessHook(stage, payload, cwd) {
  const cmd = \`\${COMMAND_PREFIX} hook opencode \${stage}\${TRACE_FLAG}\`;
  return spawnSync(cmd, {
    cwd,
    shell: true,
    encoding: "utf8",
    input: JSON.stringify(payload),
  });
}

function appendToEventOutput(event, extraOutput, text) {
  if (extraOutput && typeof extraOutput === "object" && typeof extraOutput.output === "string") {
    extraOutput.output = extraOutput.output ? \`\${extraOutput.output}\\n\\n\${text}\` : text;
    return true;
  }
  if (event && typeof event === "object") {
    if (typeof event.output === "string") {
      event.output = event.output ? \`\${event.output}\\n\\n\${text}\` : text;
      return true;
    }
    if (event.output && typeof event.output === "object" && typeof event.output.output === "string") {
      event.output.output = event.output.output ? \`\${event.output.output}\\n\\n\${text}\` : text;
      return true;
    }
    if (typeof event.result === "string") {
      event.result = event.result ? \`\${event.result}\\n\\n\${text}\` : text;
      return true;
    }
  }
  return false;
}

export const MicroHarnessPlugin = {
  id: "microharness",
  async setup(ctx) {
    const repoDir =
      ctx?.location?.directory ||
      ctx?.location?.project?.directory ||
      (typeof ctx?.directory === "string" ? ctx.directory : "") ||
      process.cwd();

    const pendingCalls = new Map();

    const makeCallKey = (event) => {
      const sid = event?.sessionID || event?.sessionId || "opencode";
      const cid = event?.callID || event?.callId || event?.id || "";
      return cid ? \`\${sid}:\${cid}\` : \`\${sid}:\${event?.tool || ""}\`;
    };

    await ctx.tool.hook("execute.before", async (event, extra) => {
      const args = event?.args ?? event?.input ?? extra?.args ?? {};
      const sessionId = event?.sessionID || event?.sessionId || "opencode";
      const key = makeCallKey(event);

      const res = runMicroHarnessHook(
        "pre-tool",
        {
          session_id: sessionId,
          tool_name: event?.tool || "",
          tool_input: args,
          cwd: repoDir,
        },
        repoDir,
      );

      if (res.status === 2) {
        throw new Error((res.stderr || "Blocked by MicroHarness policy").trim());
      }

      let pendingContext = "";
      if (res.status === 0 && res.stdout && res.stdout.trim() !== "") {
        try {
          const parsed = JSON.parse(res.stdout);
          if (typeof parsed?.additionalContext === "string") {
            pendingContext = parsed.additionalContext;
          }
        } catch {
          // Ignore non-JSON stdout
        }
      }

      if (pendingContext && ctx?.session?.instructions?.entry?.put && event?.sessionID) {
        try {
          await ctx.session.instructions.entry.put({
            sessionID: event.sessionID,
            key: \`microharness:\${key}\`,
            value: pendingContext,
          });
          pendingContext = "";
        } catch {
          // Fall back to appending into tool output in execute.after
        }
      }

      pendingCalls.set(key, { args, pendingContext });
    });

    await ctx.tool.hook("execute.after", async (event, extraOutput) => {
      const key = makeCallKey(event);
      const saved = pendingCalls.get(key);
      pendingCalls.delete(key);

      const args = saved?.args ?? event?.args ?? event?.input ?? {};
      const sessionId = event?.sessionID || event?.sessionId || "opencode";

      const res = runMicroHarnessHook(
        "post-tool",
        {
          session_id: sessionId,
          tool_name: event?.tool || "",
          tool_input: args,
          cwd: repoDir,
        },
        repoDir,
      );

      const sections = [];
      if (saved?.pendingContext) {
        sections.push(saved.pendingContext);
      }
      if (res.status === 2) {
        sections.push((res.stderr || "MicroHarness post-tool check failed").trim());
      }

      if (sections.length > 0) {
        const addition = sections.join("\\n\\n");
        const attached = appendToEventOutput(event, extraOutput, addition);
        if (!attached && res.status === 2) {
          throw new Error(addition);
        }
      }
    });
  },
};

export default MicroHarnessPlugin;
`;

  fs.mkdirSync(path.dirname(pluginPath), { recursive: true });
  fs.writeFileSync(pluginPath, pluginSource, "utf8");

  return {
    agent: "opencode",
    pluginPath,
    created,
    notes: [
      "OpenCode v2 auto-loads plugins from .opencode/plugins/ (restart OpenCode or run /reload).",
    ],
  };
}
