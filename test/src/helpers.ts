// Fixture builders for the kantoku test suite.
//
// Everything here exists to recreate ONE scenario faithfully: kantoku running as an
// installed Copilot plugin, where the process cwd is the extension host's cwd
// (`~/.copilot`) and the repository is somewhere else entirely. That mismatch is the
// bug these tests exist to prevent from returning.
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** Repo root of this checkout (test/dist/<file> → ../../..). */
export const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

/** Absolute path to a file in the engine under test. */
export function enginePath(...parts: string[]): string {
  return join(REPO, ".kantoku", ...parts);
}

/** file:// URL for importing the engine from compiled test code. */
export function engineUrl(...parts: string[]): string {
  return new URL(`file://${enginePath(...parts)}`).href;
}

const created: string[] = [];

/**
 * A throwaway directory, removed by cleanupFixtures().
 *
 * realpath'd on purpose: on macOS the temp dir is a symlink (/var → /private/var),
 * and process.cwd() reports the resolved path. Without this, every "cwd walked up to
 * the fixture" assertion would compare two spellings of the same directory.
 */
export function tempDir(prefix = "kantoku-test-"): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  created.push(dir);
  return dir;
}

export function cleanupFixtures(): void {
  while (created.length) {
    const dir = created.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
}

export interface FakeHome {
  /** Stands in for $HOME. */
  home: string;
  /** Stands in for ~/.copilot — the extension host's cwd in plugin layout. */
  copilotHome: string;
  /** ~/.copilot/session-state/<id> — the session dir, NOT the repo. */
  sessionState: string;
}

/**
 * A home directory shaped like a real one in the failure scenario: it contains a
 * `.copilot` dir AND its own `.git` (a dotfiles repo). The `.git` is the trap — a
 * naive walk-up starting in `~/.copilot` reaches `$HOME` on its second step.
 */
export function makeFakeHome(): FakeHome {
  const home = tempDir("kantoku-home-");
  mkdirSync(join(home, ".git"));
  const copilotHome = join(home, ".copilot");
  const sessionState = join(copilotHome, "session-state", "abc123");
  mkdirSync(sessionState, { recursive: true });
  return { home, copilotHome, sessionState };
}

export interface FixtureRepo {
  root: string;
  /** A nested source directory, for walk-up tests. */
  nested: string;
  /** An existing source file, for edit-enforcement tests. */
  sourceFile: string;
}

/** A plain repository: a `.git` marker, a source tree, no kantoku config. */
export function makeFixtureRepo(): FixtureRepo {
  const root = tempDir("kantoku-repo-");
  mkdirSync(join(root, ".git"));
  const nested = join(root, "src", "deep");
  mkdirSync(nested, { recursive: true });
  const sourceFile = join(root, "src", "index.js");
  writeFileSync(sourceFile, "export const x = 1;\n");
  return { root, nested, sourceFile };
}

/** Environment overrides that make a child process believe it lives in fakeHome. */
export function homeEnv(fake: FakeHome): Record<string, string> {
  return { HOME: fake.home, USERPROFILE: fake.home, COPILOT_HOME: fake.copilotHome };
}

/**
 * Give a fixture repo its own `.kantoku/pipeline.json` overlay, so two fixtures can
 * be told apart by what `loadPipeline()` returns. Used to prove that pipeline
 * config follows the project root rather than sticking to whichever repo happened
 * to be resolved first.
 */
export function writeProjectPipeline(root: string, overlay: unknown): void {
  mkdirSync(join(root, ".kantoku"), { recursive: true });
  writeFileSync(join(root, ".kantoku", "pipeline.json"), JSON.stringify(overlay, null, 2));
}

/**
 * Environment for every fixture git call.
 *
 * The identity vars keep `git commit` working on machines with no user.name, and
 * pinning the config files stops a developer's global config (hooks, gpgsign,
 * default branch) from changing what the fixtures build. `GIT_CONFIG_PARAMETERS`
 * is deliberately left alone — it is how some hosts inject `safe.bareRepository`,
 * which is why every bare-repo call below passes `--git-dir` explicitly.
 */
const GIT_ENV: Record<string, string> = {
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_SYSTEM: "/dev/null",
  GIT_AUTHOR_NAME: "Kantoku Test",
  GIT_AUTHOR_EMAIL: "test@kantoku.invalid",
  GIT_COMMITTER_NAME: "Kantoku Test",
  GIT_COMMITTER_EMAIL: "test@kantoku.invalid",
  GIT_TERMINAL_PROMPT: "0",
};

/** Run git in `cwd` and return trimmed stdout. Throws on non-zero exit. */
export function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, ...GIT_ENV },
  }).trim();
}

export interface GitFixture {
  /** The working clone — the "branch we are working on" in the gate's terms. */
  root: string;
  /** Path to the bare repository the clone calls `origin`. */
  remote: string;
  /** A second clone used only to publish new commits to `remote`. */
  seed: string;
  /** The default branch name. */
  base: string;
}

/**
 * A real git triangle: a bare remote, a seed clone that pushes to it, and the
 * working clone under test.
 *
 * Unlike makeFixtureRepo (a bare `.git` directory), this has to be genuine —
 * the freshness gate calls `git fetch` and `git merge-base`, so nothing short of
 * a real repository exercises it. The remote is a local path, so the fetch is
 * real but offline.
 *
 * HEAD is set with `symbolic-ref` rather than relying on `init.defaultBranch`,
 * which varies by git version and user config.
 */
export function makeGitFixture(base = "main"): GitFixture {
  const dir = tempDir("kantoku-git-");
  const remote = join(dir, "remote.git");
  const seed = join(dir, "seed");
  const root = join(dir, "work");

  execFileSync("git", ["init", "--bare", "--quiet", remote], { env: { ...process.env, ...GIT_ENV } });
  execFileSync("git", ["--git-dir", remote, "symbolic-ref", "HEAD", `refs/heads/${base}`], {
    env: { ...process.env, ...GIT_ENV },
  });

  mkdirSync(seed, { recursive: true });
  git(seed, "init", "--quiet");
  git(seed, "symbolic-ref", "HEAD", `refs/heads/${base}`);
  writeFileSync(join(seed, "shared.txt"), "base\n");
  git(seed, "add", "-A");
  git(seed, "commit", "--quiet", "-m", "initial");
  git(seed, "remote", "add", "origin", remote);
  git(seed, "push", "--quiet", "origin", base);

  execFileSync("git", ["clone", "--quiet", remote, root], { env: { ...process.env, ...GIT_ENV } });

  return { root, remote, seed, base };
}

/**
 * Publish a new commit on the remote's default branch.
 *
 * The working clone is untouched, so its `origin/<base>` remote-tracking ref goes
 * stale — which is the interesting case: a gate that trusted the local ref instead
 * of fetching would wrongly report the branch as up to date.
 */
export function advanceRemote(fixture: GitFixture, content = "moved on\n"): string {
  writeFileSync(join(fixture.seed, "shared.txt"), content);
  git(fixture.seed, "commit", "--quiet", "-am", "remote moves ahead");
  git(fixture.seed, "push", "--quiet", "origin", fixture.base);
  return git(fixture.seed, "rev-parse", "HEAD");
}

/** Create and check out a branch in the working clone, with one commit on it. */
export function branchWithCommit(fixture: GitFixture, name = "feature"): void {
  git(fixture.root, "checkout", "--quiet", "-b", name);
  writeFileSync(join(fixture.root, "mine.txt"), "my work\n");
  git(fixture.root, "add", "-A");
  git(fixture.root, "commit", "--quiet", "-m", `work on ${name}`);
}
