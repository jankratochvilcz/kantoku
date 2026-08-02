// Run persistence. Plain JSON files, atomic writes, zero native deps.
// Layout:
//   runs/<runId>/state.json          canonical run state
//   runs/<runId>/artifacts/          phase artifacts Copilot writes
//   runs/by-session/<enc>.json       { runId } pointer → the session's active run
import {
  mkdirSync,
  readFileSync,
  writeFileSync,
  renameSync,
  existsSync,
  readdirSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname } from "node:path";
import {
  runsDir,
  bySessionDir,
  runDir,
  statePath,
  artifactsDir,
  sessionPointerPath,
} from "./paths.mjs";

const TERMINAL = new Set(["done", "cancelled"]);

function ensureDir(d) {
  mkdirSync(d, { recursive: true });
}

function atomicWriteJson(file, obj) {
  ensureDir(dirname(file));
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, JSON.stringify(obj, null, 2));
  renameSync(tmp, file);
}

export function newRunId() {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  return `${stamp}-${randomUUID().slice(0, 8)}`;
}

export function createRun(state) {
  ensureDir(artifactsDir(state.runId));
  saveRun(state);
  if (state.sessionId) setActiveRun(state.sessionId, state.runId);
  return state;
}

export function loadRun(runId) {
  const file = statePath(runId);
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

export function saveRun(state) {
  state.updatedAt = new Date().toISOString();
  atomicWriteJson(statePath(state.runId), state);
  return state;
}

export function setActiveRun(sessionId, runId) {
  ensureDir(bySessionDir());
  const tmp = `${sessionPointerPath(sessionId)}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify({ runId, at: new Date().toISOString() }));
  renameSync(tmp, sessionPointerPath(sessionId));
}

export function clearActiveRun(sessionId) {
  const file = sessionPointerPath(sessionId);
  if (existsSync(file)) {
    try {
      writeFileSync(file, JSON.stringify({ runId: null, at: new Date().toISOString() }));
    } catch {
      /* ignore */
    }
  }
}

// Resolve the active, non-terminal run for a session. Returns state or null.
export function activeRunForSession(sessionId) {
  const file = sessionPointerPath(sessionId);
  if (!existsSync(file)) return null;
  let ptr;
  try {
    ptr = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
  if (!ptr || !ptr.runId) return null;
  const state = loadRun(ptr.runId);
  if (!state) return null;
  if (TERMINAL.has(state.status)) return null;
  return state;
}

export function isTerminal(status) {
  return TERMINAL.has(status);
}

export function listRuns() {
  const dir = runsDir();
  if (!existsSync(dir)) return [];
  const out = [];
  for (const name of readdirSync(dir)) {
    if (name === "by-session") continue;
    const s = loadRun(name);
    if (s) out.push(s);
  }
  out.sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
  return out;
}

export { artifactsDir };
