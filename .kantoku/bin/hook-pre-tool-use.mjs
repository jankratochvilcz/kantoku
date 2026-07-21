#!/usr/bin/env node
// preToolUse hook: rejects out-of-phase source edits. When a run is active and the
// current phase is not allowed to edit source, deny file-mutating tools whose target
// is a repo source path. Artifacts under runs/, plan.md, session-state and tmp stay
// writable so Copilot can still record phase deliverables.
//
// This hook is fail-CLOSED on non-zero exit (the tool would be denied). To avoid
// blocking ALL edits on a harness bug, we catch everything and ALLOW on error,
// exiting 0. We only ever emit "deny" when we positively determine out-of-phase.
import { decideEdit } from "../src/conductor.mjs";

async function readStdin() {
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  return Buffer.concat(chunks).toString("utf8");
}

function emit(permissionDecision, permissionDecisionReason) {
  process.stdout.write(JSON.stringify({ permissionDecision, permissionDecisionReason }));
}

const PATH_KEYS = ["path", "file_path", "filePath", "target_file", "notebook_path"];

function extractPath(args) {
  if (!args || typeof args !== "object") return null;
  for (const k of PATH_KEYS) {
    if (typeof args[k] === "string" && args[k].length) return args[k];
  }
  return null;
}

try {
  const raw = await readStdin();
  const payload = raw ? JSON.parse(raw) : {};
  const sessionId = payload.sessionId || payload.session_id;
  const args = payload.toolArgs || payload.tool_args || payload.arguments || {};
  const filePath = extractPath(args);
  const decision = decideEdit({ sessionId, filePath });
  if (decision.allow) {
    emit("allow", "");
  } else {
    emit("deny", decision.reason);
  }
} catch (err) {
  // fail-open at the script level: allow rather than block every edit on a bug
  emit("allow", `kantoku pre-tool-use error (allowing): ${String(err && err.message ? err.message : err)}`);
}
process.exit(0);
