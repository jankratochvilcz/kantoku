#!/usr/bin/env node
// agentStop hook: forces Copilot to keep working until the active phase's gate is
// green (or the run is awaiting a human / done). Reads stdin JSON payload, resolves
// the session's active run, and emits a block/allow decision.
//
// FAIL-OPEN BY DESIGN: any internal error → allow (never trap the user in an
// infinite block). Enforcement degrades to "off" on a harness bug, never to "stuck".
//
// The conductor (which pulls in paths.mjs) is imported DYNAMICALLY, after we've had
// a chance to pin the project root from the hook payload.

async function readStdin() {
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  return Buffer.concat(chunks).toString("utf8");
}

function emit(obj) {
  process.stdout.write(JSON.stringify(obj));
}

// The host tells us the session's working directory; pin the project root to it so
// this hook reads the SAME run state the extension writes. `workingDirectory` is
// declared on the SDK's BaseHookInput and is therefore present on every hook input,
// which makes it the reliable signal — the others are tolerated aliases.
//
// Deliberately NOT consulted: `workspacePath`. That is the session-state directory
// (~/.copilot/session-state/<id>), not the repository; trusting it pointed the root
// at the Copilot home.
function projectRootFromPayload(p) {
  return (
    p.workingDirectory ||
    p.working_directory ||
    p.projectRoot ||
    p.project_root ||
    p.workspaceRoot ||
    p.workspace_root ||
    p.repoRoot ||
    p.cwd ||
    null
  );
}

try {
  const raw = await readStdin();
  const payload = raw ? JSON.parse(raw) : {};
  const C = await import("../src/conductor.mjs");
  C.setProjectRoot(projectRootFromPayload(payload));

  const rootInfo = C.projectRootInfo();
  if (!rootInfo.root) {
    // Fail open, but say so — see the note in hook-pre-tool-use.mjs.
    emit({
      _kantokuEnforcement: "off",
      _kantokuError:
        "kantoku: the project root could not be determined, so turn-end enforcement is OFF. " +
        "Set KANTOKU_PROJECT_ROOT to your repository to re-enable it.",
    });
    process.exit(0);
  }

  const sessionId = payload.sessionId || payload.session_id;
  const decision = C.decideAgentStop({ sessionId });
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
