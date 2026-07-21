#!/usr/bin/env node
// agentStop hook: forces Copilot to keep working until the active phase's gate is
// green (or the run is awaiting a human / done). Reads stdin JSON payload, resolves
// the session's active run, and emits a block/allow decision.
//
// FAIL-OPEN BY DESIGN: any internal error → allow (never trap the user in an
// infinite block). Enforcement degrades to "off" on a harness bug, never to "stuck".
//
// The conductor (which pulls in paths.mjs) is imported DYNAMICALLY, after we've had
// a chance to pin KANTOKU_PROJECT_ROOT from the hook payload.

async function readStdin() {
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  return Buffer.concat(chunks).toString("utf8");
}

function emit(obj) {
  process.stdout.write(JSON.stringify(obj));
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

try {
  const raw = await readStdin();
  const payload = raw ? JSON.parse(raw) : {};
  if (!process.env.KANTOKU_PROJECT_ROOT) {
    const root = projectRootFromPayload(payload);
    if (root) process.env.KANTOKU_PROJECT_ROOT = String(root);
  }
  const { decideAgentStop } = await import("../src/conductor.mjs");
  const sessionId = payload.sessionId || payload.session_id;
  const decision = decideAgentStop({ sessionId });
  if (decision.block) {
    emit({ decision: "block", reason: decision.reason });
  } else {
    emit({});
  }
} catch (err) {
  // fail-open: allow the turn to end
  emit({ _kantokuError: String(err && err.message ? err.message : err) });
}
process.exit(0);
