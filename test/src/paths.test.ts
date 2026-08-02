// Project-root resolution.
//
// The scenario under test throughout: kantoku installed as a Copilot plugin, so the
// process cwd is the extension host's cwd (`~/.copilot`) while the repository is
// somewhere else. Guessing in that situation produced `~/.copilot` as "the repo",
// which silently misdirected gate commands, disabled edit enforcement, and split run
// state between the extension and the hooks.
import { test, before, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import {
  cleanupFixtures,
  enginePath,
  makeFakeHome,
  makeFixtureRepo,
  tempDir,
  REPO,
  type FakeHome,
  type FixtureRepo,
} from "./helpers.js";
import { loadPaths, type PathsModule } from "./engine.js";

let paths: PathsModule;
let home: FakeHome;
let repo: FixtureRepo;
const originalCwd = process.cwd();
const originalEnv = { ...process.env };

before(async () => {
  paths = await loadPaths();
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

// --- The regression itself ---------------------------------------------------

test("refuses to resolve when cwd is the Copilot home, even with a $HOME/.git above it", () => {
  // Exactly the production failure: extension host cwd = ~/.copilot, and $HOME
  // happens to be a dotfiles repo. The old code answered "~/.copilot"; a naive
  // walk-up would answer "$HOME". Both are wrong, so the only correct answer is none.
  process.chdir(home.copilotHome);
  paths.resetProjectRoot();

  assert.throws(() => paths.projectRoot(), /KANTOKU_PROJECT_ROOT/);
  assert.equal(paths.projectRootInfo().root, null);
});

test("importing the engine writes nothing to disk", () => {
  // The original bug created ~/.copilot/.kantoku/ as a side effect of module load.
  // Resolution is lazy now, so a bare import must touch nothing.
  const fakeHome = tempDir("kantoku-import-");
  const copilot = join(fakeHome, ".copilot");
  mkdirSync(copilot, { recursive: true });

  const res = spawnSync(process.execPath, ["--input-type=module", "-e", `await import(${JSON.stringify(`file://${enginePath("src", "conductor.mjs")}`)});`], {
    cwd: copilot,
    env: { ...process.env, HOME: fakeHome, USERPROFILE: fakeHome, COPILOT_HOME: copilot, KANTOKU_PROJECT_ROOT: "" },
    encoding: "utf8",
  });

  assert.equal(res.status, 0, `import failed: ${res.stderr}`);
  assert.equal(existsSync(join(copilot, ".kantoku")), false, "import created .kantoku under the Copilot home");
  assert.equal(existsSync(join(fakeHome, ".kantoku")), false, "import created .kantoku under the home dir");
});

// --- Resolution order --------------------------------------------------------

test("KANTOKU_PROJECT_ROOT wins over everything, verbatim", () => {
  // An explicit override must work even for a layout the plausibility guard refuses;
  // that is the entire point of an escape hatch.
  const insideCopilotHome = join(home.copilotHome, "weird-but-explicit");
  mkdirSync(insideCopilotHome, { recursive: true });
  process.env["KANTOKU_PROJECT_ROOT"] = insideCopilotHome;
  paths.setProjectRoot(repo.root); // a host pin must not displace it

  assert.equal(paths.projectRoot(), insideCopilotHome);
  assert.equal(paths.projectRootInfo().source, "env");
});

test("a host pin wins over the cwd walk-up", () => {
  process.chdir(repo.root);
  const other = makeFixtureRepo();
  assert.equal(paths.setProjectRoot(other.root), true);

  assert.equal(paths.projectRoot(), other.root);
  assert.equal(paths.projectRootInfo().source, "host-pin");
});

test("the env override outranks a host pin", () => {
  // Hooks call setProjectRoot() unconditionally; an operator override must still win.
  const other = makeFixtureRepo();
  process.env["KANTOKU_PROJECT_ROOT"] = other.root;
  paths.setProjectRoot(repo.root);

  assert.equal(paths.projectRoot(), other.root);
  assert.equal(paths.projectRootInfo().source, "env");
});

test("walks up from a nested directory to the .git root", () => {
  process.chdir(repo.nested);
  paths.resetProjectRoot();

  assert.equal(paths.projectRoot(), repo.root);
  assert.equal(paths.projectRootInfo().source, "cwd-walkup");
});

test("accepts a project .kantoku/ directory as a weaker signal than .git", () => {
  const selfHosted = tempDir("kantoku-selfhost-");
  mkdirSync(join(selfHosted, ".kantoku"), { recursive: true });
  const nested = join(selfHosted, "pkg");
  mkdirSync(nested);
  process.chdir(nested);
  paths.resetProjectRoot();

  assert.equal(paths.projectRoot(), selfHosted);
});

test("a later, better host signal corrects an earlier one", () => {
  // onSessionStart may pin from a weaker source than a later hook payload.
  const better = makeFixtureRepo();
  paths.setProjectRoot(repo.root);
  assert.equal(paths.projectRoot(), repo.root);
  paths.setProjectRoot(better.root);

  assert.equal(paths.projectRoot(), better.root);
});

test("a memoised cwd-walkup does not outrank a later host pin", () => {
  // The trap a host wrapper falls into: projectRootInfo() is not a passive query —
  // it resolves and MEMOISES, so an early call from a process whose cwd sits in some
  // unrelated repo (a sibling git worktree, or wherever `copilot` was launched) will
  // report a perfectly plausible root. A host that treats "a root exists" as "we are
  // done" then never sends its own signal and is silently wrong for the whole
  // process lifetime. Only the source tells you whether the answer is authoritative.
  const sessionRepo = makeFixtureRepo();
  process.chdir(repo.nested);
  paths.resetProjectRoot();

  const guessed = paths.projectRootInfo();
  assert.equal(guessed.root, repo.root);
  assert.equal(guessed.source, "cwd-walkup", "precondition: the guess is memoised");

  assert.equal(paths.setProjectRoot(sessionRepo.root), true);
  assert.equal(paths.projectRoot(), sessionRepo.root);
  assert.equal(paths.projectRootInfo().source, "host-pin");
});

// --- The trust guard ---------------------------------------------------------

test("rejects untrusted candidate roots", () => {
  const cases: Array<[string, RegExp]> = [
    [home.copilotHome, /Copilot home/],
    [home.sessionState, /Copilot home/],
    [home.home, /home directory itself/],
    [enginePath(), /own engine dir/],
    [join(repo.root, "does-not-exist"), /does not exist/],
    [repo.sourceFile, /not a directory/],
    ["/", /filesystem root/],
  ];

  for (const [dir, expected] of cases) {
    const rejection = paths.projectRootRejection(dir);
    assert.ok(rejection, `expected ${dir} to be rejected`);
    assert.match(rejection, expected);
    assert.equal(paths.isPlausibleProjectRoot(dir), false);
    assert.equal(paths.setProjectRoot(dir), false, `setProjectRoot accepted ${dir}`);
  }
});

test("setProjectRoot accepts a real repo and reports success", () => {
  assert.equal(paths.setProjectRoot(repo.root), true);
  assert.equal(paths.projectRoot(), repo.root);
});

test("setProjectRoot ignores empty and missing values without throwing", () => {
  for (const value of [null, undefined, "", "   "]) {
    assert.equal(paths.setProjectRoot(value), false);
  }
});

test("a rejected pin is named in the failure message", () => {
  process.chdir(home.copilotHome);
  paths.resetProjectRoot();
  paths.setProjectRoot(home.sessionState);

  const info = paths.projectRootInfo();
  assert.equal(info.root, null);
  assert.equal(info.source, "unresolved");
  assert.match(String(info.error), /Copilot home/);
});

// --- Derived paths -----------------------------------------------------------

test("every run-state path hangs off the resolved root", () => {
  paths.setProjectRoot(repo.root);
  const kantoku = join(repo.root, ".kantoku");

  assert.equal(paths.projectKantokuDir(), kantoku);
  assert.equal(paths.runsDir(), join(kantoku, "runs"));
  assert.equal(paths.bySessionDir(), join(kantoku, "runs", "by-session"));
  assert.equal(paths.runDir("r1"), join(kantoku, "runs", "r1"));
  assert.equal(paths.statePath("r1"), join(kantoku, "runs", "r1", "state.json"));
  assert.equal(paths.artifactsDir("r1"), join(kantoku, "runs", "r1", "artifacts"));
  assert.equal(paths.sessionPointerPath("s/1"), join(kantoku, "runs", "by-session", "s%2F1.json"));
  assert.equal(paths.repoRoot(), repo.root);
});

test("derived paths propagate the resolution failure rather than inventing a location", () => {
  process.chdir(home.copilotHome);
  paths.resetProjectRoot();

  for (const fn of [
    () => paths.runsDir(),
    () => paths.bySessionDir(),
    () => paths.projectPipelinePath(),
    () => paths.repoRoot(),
  ]) {
    assert.throws(fn, /KANTOKU_PROJECT_ROOT/);
  }
});

// --- Project-first lookup with engine fallback -------------------------------

test("project config overrides the bundled default; otherwise the default is used", () => {
  paths.setProjectRoot(repo.root);

  // No project config yet → bundled defaults.
  assert.deepEqual(paths.resolvePipelineSource(), {
    path: paths.DEFAULT_PIPELINE_PATH,
    isProjectLocal: false,
  });
  assert.equal(paths.personaPath("product"), join(paths.DEFAULT_PERSONAS_DIR, "product.md"));

  // Drop project-local overrides in and they take precedence.
  const personas = join(repo.root, ".kantoku", "personas");
  mkdirSync(personas, { recursive: true });
  writeFileSync(join(repo.root, ".kantoku", "pipeline.json"), "{}\n");
  writeFileSync(join(personas, "product.md"), "# local\n");

  assert.deepEqual(paths.resolvePipelineSource(), {
    path: join(repo.root, ".kantoku", "pipeline.json"),
    isProjectLocal: true,
  });
  assert.equal(paths.personaPath("product"), join(personas, "product.md"));
});

test("scriptPath refuses traversal and falls back to the bundled scripts", () => {
  paths.setProjectRoot(repo.root);

  assert.equal(paths.scriptPath("../../etc/passwd"), null);
  assert.equal(paths.scriptPath("nope-does-not-exist"), null);

  const scripts = join(repo.root, ".kantoku", "scripts");
  mkdirSync(scripts, { recursive: true });
  writeFileSync(join(scripts, "custom.sh"), "#!/bin/sh\n");
  assert.equal(paths.scriptPath("custom"), join(scripts, "custom.sh"));
});

test("engine-relative constants never depend on the project root", () => {
  // PLUGIN_DIR comes from import.meta.url, so it must be correct even when the
  // project root is unresolvable.
  process.chdir(home.copilotHome);
  paths.resetProjectRoot();

  assert.equal(paths.PLUGIN_DIR, join(REPO, ".kantoku"));
  assert.equal(existsSync(paths.DEFAULT_PIPELINE_PATH), true);
});
