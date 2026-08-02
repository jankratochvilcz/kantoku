// Fixture builders for the kantoku test suite.
//
// Everything here exists to recreate ONE scenario faithfully: kantoku running as an
// installed Copilot plugin, where the process cwd is the extension host's cwd
// (`~/.copilot`) and the repository is somewhere else entirely. That mismatch is the
// bug these tests exist to prevent from returning.
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync } from "node:fs";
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
