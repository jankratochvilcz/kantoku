// Run state and edit enforcement follow the resolved project root.
//
// These are the two guarantees the root bug voided from inside the conductor: run
// state was written under the Copilot home instead of the repo, and decideEdit()
// treated every real repo file as "outside the repo" and allowed it in every phase.
import { test, before, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  cleanupFixtures,
  makeFakeHome,
  makeFixtureRepo,
  tempDir,
  writeProjectPipeline,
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

test("run state is written into the pinned repo, not the Copilot home", () => {
  process.chdir(home.copilotHome); // the extension host's cwd
  conductor.setProjectRoot(repo.root); // ...corrected by the host signal

  const started = conductor.start({ sessionId: "s1", request: "fix the thing" });
  assert.equal(started.ok, true);

  const runs = join(repo.root, ".kantoku", "runs");
  assert.ok(existsSync(join(runs, String(started.runId), "state.json")), "state.json not in the repo");
  assert.ok(readdirSync(join(runs, "by-session")).length > 0, "no session pointer in the repo");
  assert.equal(existsSync(join(home.copilotHome, ".kantoku")), false, "wrote into the Copilot home");
  assert.equal(existsSync(join(home.home, ".kantoku")), false, "wrote into the home directory");
});

test("status reports the resolved root and how it was determined", () => {
  conductor.setProjectRoot(repo.root);
  conductor.start({ sessionId: "s-status", request: "fix the thing" });

  const st = conductor.status({ sessionId: "s-status" });
  assert.equal(st.ok, true);
  assert.equal(st.projectRoot?.root, repo.root);
  assert.equal(st.projectRoot?.source, "host-pin");
});

test("start fails loudly and writes nothing when the root is unknown", () => {
  // The old behaviour: silently adopt ~/.copilot and carry on. A run that cannot say
  // where it lives must not start at all.
  process.chdir(home.copilotHome);
  paths.resetProjectRoot();

  assert.throws(() => conductor.start({ sessionId: "s2", request: "fix the thing" }), /KANTOKU_PROJECT_ROOT/);
  assert.equal(existsSync(join(home.copilotHome, ".kantoku")), false);
  assert.equal(existsSync(join(home.home, ".kantoku")), false);
});

test("decideEdit blocks repo source outside the implementation phase", () => {
  // Guarantee #2. With a wrong root every repo file looked "outside the repo", so
  // this returned allow:true for everything, in every phase.
  conductor.setProjectRoot(repo.root);
  const started = conductor.start({ sessionId: "s3", request: "fix the thing" });
  assert.notEqual(started.phase, "implementation", "fixture assumes the run does not start in implementation");

  const decision = conductor.decideEdit({ sessionId: "s3", filePath: repo.sourceFile });
  assert.equal(decision.allow, false);
  assert.match(String(decision.reason), /BLOCKED/);
});

test("decideEdit still allows artifacts, plan.md and paths outside the repo", () => {
  conductor.setProjectRoot(repo.root);
  const started = conductor.start({ sessionId: "s4", request: "fix the thing" });
  const artifacts = join(repo.root, ".kantoku", "runs", String(started.runId), "artifacts", "product-spec.md");
  const elsewhere = makeFixtureRepo();

  for (const filePath of [artifacts, join(repo.root, "plan.md"), elsewhere.sourceFile]) {
    assert.equal(conductor.decideEdit({ sessionId: "s4", filePath }).allow, true, `blocked ${filePath}`);
  }
});

test("a repo under the system temp dir is still governed source", () => {
  // decideEdit used to allow anything under os.tmpdir() *before* asking whether the
  // path was inside the repo, so a checkout living under the temp dir had
  // enforcement silently switched off — the same class of quiet failure as the root
  // bug itself. Every fixture repo here is under the temp dir, so this also keeps
  // the guarantee-#2 tests from passing for the wrong reason on platforms where
  // os.tmpdir() is not a symlink (Linux).
  assert.ok(
    repo.root.startsWith(realpathSync(tmpdir())),
    "precondition: fixture repos live under the system temp dir",
  );
  conductor.setProjectRoot(repo.root);
  conductor.start({ sessionId: "s-tmp", request: "fix the thing" });

  assert.equal(conductor.decideEdit({ sessionId: "s-tmp", filePath: repo.sourceFile }).allow, false);
  // ...while genuine scratch outside the repo stays writable.
  assert.equal(
    conductor.decideEdit({ sessionId: "s-tmp", filePath: join(tempDir(), "scratch.txt") }).allow,
    true,
  );
});

test("pipeline config follows the project root without an explicit cache clear", () => {
  // loadPipeline() memoises, and its content is root-derived. A host that corrects
  // the root mid-process must not keep being served the previous project's phases,
  // gates and editsSource flags — decideEdit consults exactly those.
  const other = makeFixtureRepo();
  writeProjectPipeline(repo.root, { phases: { product: { title: "First repo product" } } });
  writeProjectPipeline(other.root, { phases: { product: { title: "Second repo product" } } });

  conductor.setProjectRoot(repo.root);
  const first = pipeline.loadPipeline().phases.find((p) => p.id === "product");
  assert.equal(first?.title, "First repo product");

  conductor.setProjectRoot(other.root);
  const second = pipeline.loadPipeline().phases.find((p) => p.id === "product");
  assert.equal(second?.title, "Second repo product", "pipeline stayed pinned to the previous root");
});

test("decideAgentStop blocks turn-end while a phase is incomplete", () => {
  // Guarantee #3, from the conductor's side: the hooks read the same run state the
  // extension writes, so a run started under the repo root must be visible here.
  conductor.setProjectRoot(repo.root);
  conductor.start({ sessionId: "s5", request: "fix the thing" });

  assert.equal(conductor.decideAgentStop({ sessionId: "s5" }).block, true);
  assert.equal(conductor.decideAgentStop({ sessionId: "unknown-session" }).block, false);
});
