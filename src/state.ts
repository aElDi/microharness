import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { TraceEvent } from "./types.ts";

export interface SessionState {
  repoRoot: string;
  sessionId: string;
  alreadyInjected: string[];
  updatedAt: string;
}

/**
 * Compute a cross-platform session state path inside `os.tmpdir()`,
 * scoped by repository path hash and session ID so concurrent sessions do not collide.
 */
export function getSessionStatePath(repoRoot: string, sessionId: string): string {
  const repoHash = crypto
    .createHash("sha256")
    .update(path.resolve(repoRoot))
    .digest("hex")
    .slice(0, 12);
  const safeSession = sessionId.replace(/[^a-zA-Z0-9_-]/g, "_");
  return path.join(os.tmpdir(), "microharness", `${repoHash}-${safeSession}.state.json`);
}

export function loadSessionState(repoRoot: string, sessionId: string): SessionState {
  const statePath = getSessionStatePath(repoRoot, sessionId);
  try {
    const raw = JSON.parse(fs.readFileSync(statePath, "utf8")) as Partial<SessionState>;
    return {
      repoRoot: path.resolve(repoRoot),
      sessionId,
      alreadyInjected: Array.isArray(raw.alreadyInjected) ? raw.alreadyInjected : [],
      updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : new Date().toISOString(),
    };
  } catch {
    return {
      repoRoot: path.resolve(repoRoot),
      sessionId,
      alreadyInjected: [],
      updatedAt: new Date().toISOString(),
    };
  }
}

export function saveSessionState(state: SessionState): void {
  const statePath = getSessionStatePath(state.repoRoot, state.sessionId);
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  const payload: SessionState = {
    ...state,
    alreadyInjected: Array.from(new Set(state.alreadyInjected)).sort(),
    updatedAt: new Date().toISOString(),
  };
  fs.writeFileSync(statePath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
}

/**
 * Append a structured event line to a JSONL trace log.
 */
export function appendTraceEvent(traceFilePath: string, event: Omit<TraceEvent, "timestamp">): void {
  const fullEvent: TraceEvent = {
    timestamp: new Date().toISOString(),
    ...event,
  };
  fs.mkdirSync(path.dirname(traceFilePath), { recursive: true });
  fs.appendFileSync(traceFilePath, `${JSON.stringify(fullEvent)}\n`, "utf8");
}
