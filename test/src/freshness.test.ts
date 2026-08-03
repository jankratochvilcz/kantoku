// The implementation gate must refuse work built on a stale base.
//
// Verifying code against an out-of-date default branch proves nothing: the lint,
// types and tests all passed against a tree that no longer exists. This gate
// fetches the default branch and fails unless the working branch already contains
// its tip, telling the agent to rebase.
//
// Driven through gates.runHardGate — the path workflow_submit takes — so the
// script is exercised exactly as it ships: spawned by the engine, its verdict read
// from the persisted gate log.
import { test, before, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync, readFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import {
  REPO,
  advanceRemote,
  branchWithCommit,
  cleanupFixtures,
  git,
  makeGitFixture,
  type GitFixture,
} from "./helpers.js";
import { loadGates, loadPaths, loadPipelineModule, type GatesModule, type PathsModule } from "./engine.js";

let gates: GatesModule;
let paths: PathsModule;
let fixture: GitFixture;
const originalCwd = process.cwd();
const originalEnv = { ...process.env };
const ENV_KEYS = ["KANTOKU_PROJECT_ROOT", "KANTOKU_BRANCH_FRESHNESS", "KANTOKU_FRESHNESS_REMOTE"];

interface GateOutcome {
  passed: boolean;
  log: string;
}

/** Run the freshness gate against the fixture clone and return its verdict + log. */
function runFreshnessGate(runId = "r1"): GateOutcome {
  paths.setProjectRoot(fixture.root);
  const result = gates.runHardGate(
    { phases: [] },
    { runId, order: ["only"], phases: { only: { status: "in_progress" } } },
    {
      id: "only",
      hardGate: {
        commands: [{ label: "branch-freshness", run: ["kantoku:require-fresh-branch"] }],
        timeoutSec: 120,
      },
    },
  );
  const logFile = result.checks[0]?.logFile;
  assert.ok(logFile, "the gate wrote no log");
  return { passed: result.passed, log: readFileSync(logFile, "utf8") };
}

before(async () => {
  [gates, paths] = await Promise.all([loadGates(), loadPaths()]);
});

beforeEach(() => {
  process.chdir(originalCwd);
  for (const key of ENV_KEYS) delete process.env[key];
  paths.resetProjectRoot();
  fixture = makeGitFixture();
});

after(() => {
  process.chdir(originalCwd);
  for (const key of ENV_KEYS) {
    const prev = originalEnv[key];
    if (prev === undefined) delete process.env[key];
    else process.env[key] = prev;
  }
  paths.resetProjectRoot();
  cleanupFixtures();
});

test("a branch that already contains the default branch tip passes", () => {
  branchWithCommit(fixture);

  const { passed, log } = runFreshnessGate();

  assert.equal(passed, true, log);
  assert.match(log, /==> PASS/);
  assert.match(log, /up to date/);
});

test("a branch missing commits from the default branch fails", () => {
  branchWithCommit(fixture);
  advanceRemote(fixture);

  const { passed, log } = runFreshnessGate();

  assert.equal(passed, false, log);
  assert.match(log, /==> FAIL/);
  assert.match(log, /behind origin\/main/);
});

test("the failure tells the agent to rebase onto the exact base ref", () => {
  branchWithCommit(fixture);
  advanceRemote(fixture);

  const { log } = runFreshnessGate();

  // The remediation has to be executable as printed — a vague "update your branch"
  // leaves the agent to guess the ref, which is how it ends up merging instead.
  assert.match(log, /git rebase origin\/main/);
  assert.match(log, /git rebase --continue/);
});

test("staleness is detected even when the local remote-tracking ref is out of date", () => {
  branchWithCommit(fixture);
  advanceRemote(fixture);

  // The clone has never fetched, so origin/main still points at the initial commit
  // and looks like an ancestor. Only a real fetch reveals the drift.
  const localBefore = git(fixture.root, "rev-parse", "origin/main");
  const remoteHead = git(fixture.seed, "rev-parse", "HEAD");
  assert.notEqual(localBefore, remoteHead, "fixture did not create a stale tracking ref");

  const { passed, log } = runFreshnessGate();

  assert.equal(passed, false, log);
  assert.equal(git(fixture.root, "rev-parse", "origin/main"), remoteHead, "the gate did not fetch");
});

test("the gate does not merge, commit or move the branch", () => {
  branchWithCommit(fixture);
  advanceRemote(fixture);
  const headBefore = git(fixture.root, "rev-parse", "HEAD");

  runFreshnessGate();

  assert.equal(git(fixture.root, "rev-parse", "HEAD"), headBefore, "the gate rewrote the branch");
});

test("a repository with no remote passes, saying why", () => {
  branchWithCommit(fixture);
  git(fixture.root, "remote", "remove", "origin");

  const { passed, log } = runFreshnessGate();

  assert.equal(passed, true, log);
  assert.match(log, /no git remote is configured/i);
});

test("being on the default branch itself passes", () => {
  const { passed, log } = runFreshnessGate();

  assert.equal(passed, true, log);
  assert.match(log, /==> PASS/);
});

test("a detached HEAD fails — there is no branch to keep fresh", () => {
  branchWithCommit(fixture);
  git(fixture.root, "checkout", "--quiet", "--detach", "HEAD");

  const { passed, log } = runFreshnessGate();

  assert.equal(passed, false, log);
  assert.match(log, /detached/i);
});

test("an interrupted rebase fails with finish-or-abort, not a rebase instruction", () => {
  branchWithCommit(fixture);
  // A conflicting change on both sides, so `git rebase` stops midway and leaves
  // the repo in the state an agent would hit after a failed remediation.
  advanceRemote(fixture, "remote edit\n");
  writeFileSync(join(fixture.root, "shared.txt"), "local edit\n");
  git(fixture.root, "commit", "--quiet", "-am", "conflicting local edit");
  git(fixture.root, "fetch", "--quiet", "origin", "main");
  assert.throws(() => git(fixture.root, "rebase", "origin/main"), "fixture rebase did not conflict");

  const { passed, log } = runFreshnessGate();

  assert.equal(passed, false, log);
  assert.match(log, /in progress/i);
  assert.match(log, /--abort|--continue/);
});

test("a dirty tree alone does not fail the gate", () => {
  branchWithCommit(fixture);
  // The implementation phase is dirty by design — the commit-push approval has not
  // happened yet. Failing on dirtiness would make the gate permanently red.
  writeFileSync(join(fixture.root, "shared.txt"), "work in progress\n");

  const { passed, log } = runFreshnessGate();

  assert.equal(passed, true, log);
});

test("a dirty tree on a stale branch is called out as blocking the rebase", () => {
  branchWithCommit(fixture);
  advanceRemote(fixture);
  writeFileSync(join(fixture.root, "shared.txt"), "work in progress\n");

  const { passed, log } = runFreshnessGate();

  assert.equal(passed, false, log);
  assert.match(log, /git stash push/);
  assert.match(log, /shared\.txt/);
});

test("an unreachable remote fails rather than reporting a green it cannot justify", () => {
  branchWithCommit(fixture);
  git(fixture.root, "remote", "set-url", "origin", join(fixture.root, "..", "does-not-exist.git"));

  const { passed, log } = runFreshnessGate();

  assert.equal(passed, false, log);
  assert.match(log, /could not fetch/i);
  assert.match(log, /KANTOKU_BRANCH_FRESHNESS=off/);
});

test("KANTOKU_BRANCH_FRESHNESS=off skips the check without touching the network", () => {
  branchWithCommit(fixture);
  advanceRemote(fixture);
  git(fixture.root, "remote", "set-url", "origin", join(fixture.root, "..", "does-not-exist.git"));
  process.env["KANTOKU_BRANCH_FRESHNESS"] = "off";

  const { passed, log } = runFreshnessGate();

  // A broken remote URL proves no fetch was attempted: the check bails before git runs.
  assert.equal(passed, true, log);
  assert.match(log, /disabled via KANTOKU_BRANCH_FRESHNESS/);
});

test("KANTOKU_FRESHNESS_REMOTE selects the remote to compare against", () => {
  branchWithCommit(fixture);
  advanceRemote(fixture);
  git(fixture.root, "remote", "rename", "origin", "upstream");
  process.env["KANTOKU_FRESHNESS_REMOTE"] = "upstream";

  const { passed, log } = runFreshnessGate();

  assert.equal(passed, false, log);
  assert.match(log, /git rebase upstream\/main/);
});

test("the default implementation gate runs the freshness check first", async () => {
  // Wiring is part of the feature: a bundled script nobody calls protects nothing,
  // and ordering matters — verifying against a stale base is wasted work.
  const pipelineModule = await loadPipelineModule();
  process.env["KANTOKU_PROJECT_ROOT"] = REPO;
  paths.resetProjectRoot();
  const phases = pipelineModule.loadPipeline().phases;

  const implementation = phases.find((phase) => phase.id === "implementation");
  assert.ok(implementation, "the default pipeline has no implementation phase");
  const first = implementation.hardGate?.commands?.[0];
  assert.deepEqual(first?.run, ["kantoku:require-fresh-branch"]);
});

test("the bundled script is documented wherever gate scripts are listed", () => {
  // Undocumented gates get replaced by accident: overlay arrays replace rather than
  // merge, so anyone customising the implementation gate needs to know to keep this.
  const surfaces = [
    "README.md",
    join(".kantoku", "README.md"),
    join(".claude", "skills", "customize-pipeline", "SKILL.md"),
    join(".claude", "skills", "onboard", "SKILL.md"),
  ];
  for (const surface of surfaces) {
    const text = readFileSync(join(REPO, surface), "utf8");
    assert.match(text, /kantoku:require-fresh-branch/, `${surface} does not mention the script`);
  }
});

test("the gate is reported under its configured label", () => {
  branchWithCommit(fixture);
  paths.setProjectRoot(fixture.root);
  mkdirSync(join(fixture.root, ".kantoku"), { recursive: true });

  const result = gates.runHardGate(
    { phases: [] },
    { runId: "labelled", order: ["only"], phases: { only: { status: "in_progress" } } },
    {
      id: "only",
      hardGate: {
        commands: [{ label: "branch-freshness", run: ["kantoku:require-fresh-branch"] }],
        timeoutSec: 120,
      },
    },
  );

  assert.equal(result.checks[0]?.label, "branch-freshness");
});
