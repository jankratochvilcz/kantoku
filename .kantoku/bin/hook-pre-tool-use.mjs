#!/usr/bin/env node
// preToolUse hook: rejects out-of-phase source edits. When a run is active and the
// current phase is not allowed to edit source, deny file-mutating tools whose target
// is a repo source path. Artifacts under runs/, plan.md, session-state and tmp stay
// writable so Copilot can still record phase deliverables.
//
// This hook is fail-CLOSED on non-zero exit (the tool would be denied). To avoid
// blocking ALL edits on a harness bug, we catch everything and ALLOW on error,
// exiting 0. We only ever emit "deny" when we positively determine out-of-phase.
//
// The conductor (which pulls in paths.mjs) is imported DYNAMICALLY, after we've had
// a chance to pin KANTOKU_PROJECT_ROOT from the hook payload.

async function readStdin() {
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  return Buffer.concat(chunks).toString("utf8");
}

function emit(permissionDecision, permissionDecisionReason) {
  process.stdout.write(JSON.stringify({ permissionDecision, permissionDecisionReason }));
}

// If the host tells us the workspace/repo root, pin PROJECT_ROOT to it before the
// conductor (→ paths.mjs) resolves. Otherwise paths.mjs falls back to a cwd walk-up.
function projectRootFromPayload(p) {
  return (
    p.projectRoot ||
    p.project_root ||
    p.workspaceRoot ||
    p.workspace_root ||
    p.workspacePath ||
    p.repoRoot ||
    p.cwd ||
    null
  );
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
  if (!process.env.KANTOKU_PROJECT_ROOT) {
    const root = projectRootFromPayload(payload);
    if (root) process.env.KANTOKU_PROJECT_ROOT = String(root);
  }
  const { decideEdit } = await import("../src/conductor.mjs");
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
