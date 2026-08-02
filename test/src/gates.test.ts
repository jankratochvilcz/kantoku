// Gate commands must run in the repository.
//
// Guarantee #1: gates.mjs used a load-time REPO_ROOT constant, so with a mis-resolved
// root every `npm run lint` executed in ~/.copilot and failed for reasons that had
// nothing to do with the code under test.
//
// Exercised through runHardGate — the real entry point workflow_submit uses — rather
// than the private runCommand, so the test covers the path that actually ships.
import { test, before, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { cleanupFixtures, makeFakeHome, makeFixtureRepo, type FakeHome, type FixtureRepo } from "./helpers.js";
import { loadGates, loadPaths, type GateCommand, type GatesModule, type PathsModule } from "./engine.js";

let gates: GatesModule;
let paths: PathsModule;
let home: FakeHome;
let repo: FixtureRepo;
const originalCwd = process.cwd();
const originalEnv = { ...process.env };

/** Minimal pipeline/state/phase triple carrying a single command gate. */
function gateWith(commands: GateCommand[], runId = "r1") {
  return {
    pipeline: { phases: [] },
    state: { runId, order: ["only"], phases: { only: { status: "in_progress" } } },
    phase: { id: "only", hardGate: { commands, timeoutSec: 60 } },
  };
}

before(async () => {
  [gates, paths] = await Promise.all([loadGates(), loadPaths()]);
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
});

after(() => {
  process.chdir(originalCwd);
  for (const key of ["HOME", "USERPROFILE", "COPILOT_HOME", "KANTOKU_PROJECT_ROOT"]) {
    const prev = originalEnv[key];
    if (prev === undefined) delete process.env[key];
    else process.env[key] = prev;
  }
  paths.resetProjectRoot();
  cleanupFixtures();
});

test("a gate command runs in the pinned repo, not the process cwd", () => {
  process.chdir(home.copilotHome); // the extension host's cwd in plugin layout
  paths.setProjectRoot(repo.root);

  const { pipeline, state, phase } = gateWith([{ label: "pwd", run: ["pwd"] }]);
  const result = gates.runHardGate(pipeline, state, phase);

  assert.equal(result.passed, true, JSON.stringify(result.checks));
  // The full command output is persisted next to the run; that log is the evidence.
  const logFile = result.checks[0]?.logFile;
  assert.ok(logFile, "no gate log was written");
  assert.equal(readFileSync(logFile, "utf8").includes(repo.root), true, "command did not run in the repo");
});

test("a gate command sees the repo's files", () => {
  // The concrete symptom: `npm run lint` in ~/.copilot cannot find package.json, so
  // every gate failed for a reason unrelated to the code being gated.
  process.chdir(home.copilotHome);
  paths.setProjectRoot(repo.root);
  writeFileSync(join(repo.root, "marker.txt"), "present\n");

  const { pipeline, state, phase } = gateWith([{ label: "read marker", run: ["cat", "marker.txt"] }]);
  assert.equal(gates.runHardGate(pipeline, state, phase).passed, true);
});

test("a failing command fails the gate instead of throwing", () => {
  paths.setProjectRoot(repo.root);

  const { pipeline, state, phase } = gateWith([{ label: "missing", run: ["cat", "definitely-not-here.txt"] }]);
  const result = gates.runHardGate(pipeline, state, phase);

  assert.equal(result.passed, false);
  assert.match(String(result.checks[0]?.detail), /exit [1-9]/);
});

test("a relative cwd on the command resolves under the repo root", () => {
  paths.setProjectRoot(repo.root);
  const sub = join(repo.root, "packages", "app");
  mkdirSync(sub, { recursive: true });
  writeFileSync(join(sub, "here.txt"), "nested\n");

  const { pipeline, state, phase } = gateWith([
    { label: "nested", run: ["cat", "here.txt"], cwd: "packages/app" },
  ]);
  assert.equal(gates.runHardGate(pipeline, state, phase).passed, true);
});

test("gate logs are written under the repo, not the Copilot home", () => {
  process.chdir(home.copilotHome);
  paths.setProjectRoot(repo.root);

  const { pipeline, state, phase } = gateWith([{ label: "pwd", run: ["pwd"] }], "run-42");
  const result = gates.runHardGate(pipeline, state, phase);

  assert.equal(
    result.checks[0]?.logFile,
    join(repo.root, ".kantoku", "runs", "run-42", "logs", "only__pwd.log"),
  );
});

test("a gate refuses to run when the project root is unknown", () => {
  // Running gate commands in an arbitrary directory is worse than not running them:
  // the results are meaningless but would still be recorded as passing evidence.
  process.chdir(home.copilotHome);
  paths.resetProjectRoot();

  const { pipeline, state, phase } = gateWith([{ label: "pwd", run: ["pwd"] }]);
  assert.throws(() => gates.runHardGate(pipeline, state, phase), /KANTOKU_PROJECT_ROOT/);
});
