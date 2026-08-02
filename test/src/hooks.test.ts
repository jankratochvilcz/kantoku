// The extension and both hooks must agree on one project root.
//
// Guarantee #3. The hooks are separate processes spawned by the CLI, so they resolved
// the root independently of the extension. With the old code the extension wrote run
// state under ~/.copilot while the hooks looked under the repo — so the hooks saw no
// active run and never enforced anything. These tests spawn the real hook scripts,
// with the real cwd of the failure scenario, and assert they see the run.
import { test, before, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  cleanupFixtures,
  enginePath,
  homeEnv,
  makeFakeHome,
  makeFixtureRepo,
  type FakeHome,
  type FixtureRepo,
} from "./helpers.js";
import { loadConductor, loadPaths, loadPipelineModule, type ConductorModule, type PathsModule, type PipelineModule } from "./engine.js";

let conductor: ConductorModule;
let paths: PathsModule;
let pipeline: PipelineModule;
let home: FakeHome;
let repo: FixtureRepo;
const originalCwd = process.cwd();
const originalEnv = { ...process.env };

/**
 * Run a hook exactly as the CLI does: a separate node process, payload on stdin, cwd
 * set to the Copilot home (which is what actually happens in plugin layout).
 */
function runHook(script: string, payload: unknown, extraEnv: Record<string, string> = {}) {
  const res = spawnSync(process.execPath, [enginePath("bin", script)], {
    input: JSON.stringify(payload),
    cwd: home.copilotHome,
    encoding: "utf8",
    env: { ...process.env, ...homeEnv(home), KANTOKU_PROJECT_ROOT: "", ...extraEnv },
  });
  assert.equal(res.status, 0, `${script} exited ${res.status}: ${res.stderr}`);
  return JSON.parse(res.stdout || "{}") as Record<string, unknown>;
}

before(async () => {
  [conductor, paths, pipeline] = await Promise.all([loadConductor(), loadPaths(), loadPipelineModule()]);
});

beforeEach(() => {
  process.chdir(originalCwd);
  delete process.env["KANTOKU_PROJECT_ROOT"];
  home = makeFakeHome();
  repo = makeFixtureRepo();
  process.env["HOME"] = home.home;
  process.env["USERPROFILE"] = home.home;
  process.env["COPILOT_HOME"] = home.copilotHome;
  paths.resetProjectRoot();
  pipeline.clearPipelineCache();
});

after(() => {
  process.chdir(originalCwd);
  for (const key of ["HOME", "USERPROFILE", "COPILOT_HOME", "KANTOKU_PROJECT_ROOT"]) {
    const prev = originalEnv[key];
    if (prev === undefined) delete process.env[key];
    else process.env[key] = prev;
  }
  paths.resetProjectRoot();
  pipeline.clearPipelineCache();
  cleanupFixtures();
});

/** Start a run in the fixture repo, the way the extension would. */
function startRun(sessionId: string) {
  conductor.setProjectRoot(repo.root);
  const started = conductor.start({ sessionId, request: "fix the thing" });
  assert.equal(started.ok, true);
  paths.resetProjectRoot();
  return started;
}

test("agent-stop blocks turn-end for a run the extension started elsewhere", () => {
  const sessionId = "hook-stop";
  startRun(sessionId);

  const out = runHook("hook-agent-stop.mjs", { sessionId, workingDirectory: repo.root });

  assert.equal(out["decision"], "block", `expected block, got ${JSON.stringify(out)}`);
  assert.match(String(out["reason"]), /kantoku/i);
});

test("pre-tool-use denies out-of-phase source edits from a separate process", () => {
  const sessionId = "hook-edit";
  startRun(sessionId);

  const out = runHook("hook-pre-tool-use.mjs", {
    sessionId,
    workingDirectory: repo.root,
    toolArgs: { path: repo.sourceFile },
  });

  assert.equal(out["permissionDecision"], "deny", `expected deny, got ${JSON.stringify(out)}`);
  assert.match(String(out["permissionDecisionReason"]), /BLOCKED/);
});

test("hooks accept the snake_case spelling of the working directory", () => {
  // The command-hook payload is assembled by the CLI runtime, not the TS SDK, so the
  // hooks tolerate aliases rather than betting on one spelling.
  const sessionId = "hook-snake";
  startRun(sessionId);

  const out = runHook("hook-agent-stop.mjs", { session_id: sessionId, working_directory: repo.root });
  assert.equal(out["decision"], "block");
});

test("hooks ignore the session-state directory as a root candidate", () => {
  // ~/.copilot/session-state/<id> is not the repo. Trusting it is what pointed the
  // root at the Copilot home; a payload carrying only that must resolve to nothing.
  const sessionId = "hook-session-state";
  startRun(sessionId);

  const out = runHook("hook-agent-stop.mjs", { sessionId, workspacePath: home.sessionState });

  assert.notEqual(out["decision"], "block");
  assert.equal(out["_kantokuEnforcement"], "off");
  assert.match(String(out["_kantokuError"]), /KANTOKU_PROJECT_ROOT/);
});

test("hooks fail open, and say so, when the root cannot be determined", () => {
  // Never trap the user: enforcement degrades to off, never to stuck. But it must be
  // visible — silence is what let the original bug run for weeks.
  const sessionId = "hook-no-root";
  startRun(sessionId);

  const stop = runHook("hook-agent-stop.mjs", { sessionId });
  assert.notEqual(stop["decision"], "block");
  assert.equal(stop["_kantokuEnforcement"], "off");

  const edit = runHook("hook-pre-tool-use.mjs", { sessionId, toolArgs: { path: repo.sourceFile } });
  assert.equal(edit["permissionDecision"], "allow");
  assert.match(String(edit["permissionDecisionReason"]), /enforcement is OFF/);
});

test("KANTOKU_PROJECT_ROOT still works as the hooks' escape hatch", () => {
  const sessionId = "hook-env";
  startRun(sessionId);

  const out = runHook("hook-agent-stop.mjs", { sessionId }, { KANTOKU_PROJECT_ROOT: repo.root });
  assert.equal(out["decision"], "block");
});

test("hooks write no run state of their own into the Copilot home", () => {
  const sessionId = "hook-no-writes";
  startRun(sessionId);
  runHook("hook-agent-stop.mjs", { sessionId, workingDirectory: repo.root });

  for (const stray of [join(home.copilotHome, ".kantoku"), join(home.home, ".kantoku")]) {
    assert.equal(existsSync(stray), false, `hook created ${stray}`);
  }
});
