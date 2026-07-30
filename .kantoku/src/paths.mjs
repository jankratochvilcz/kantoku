// Path resolution for kantoku.
//
// There are TWO roots, and keeping them apart is what lets kantoku run either as
// an in-repo copy OR as an installed Copilot plugin:
//
//   PLUGIN_DIR   — the bundled engine + DEFAULT config. Resolved from this file's
//                  location (import.meta.url), so it always points at the shipped
//                  `.kantoku/` (whether that's in the repo or the plugin cache).
//                  Holds: src/, bin/, the default pipeline.json, default personas/.
//
//   PROJECT_ROOT — the CONSUMER repository the user is working in. This is where
//                  source lives, where gate commands run, where project-local
//                  config (`.kantoku/pipeline.json`, `.kantoku/personas/*`) is read
//                  from, and where run state is written (`.kantoku/runs/`).
//
// When kantoku is copied into a repo (self-host), PLUGIN_DIR and
// <PROJECT_ROOT>/.kantoku are the SAME directory, so behaviour is unchanged.
// When installed as a plugin, PLUGIN_DIR lives in the plugin cache while
// PROJECT_ROOT is the user's repo — config + runs correctly stay project-local.
import { fileURLToPath } from "node:url";
import { dirname, resolve, join, parse } from "node:path";
import { existsSync } from "node:fs";

const SRC_DIR = dirname(fileURLToPath(import.meta.url));

// --- Bundled engine / default config (from import.meta, never cwd) -----------
export const PLUGIN_DIR = resolve(SRC_DIR, "..");
export const HARNESS_DIR = PLUGIN_DIR; // back-compat alias
export const DEFAULT_PIPELINE_PATH = join(PLUGIN_DIR, "pipeline.json");
export const DEFAULT_PERSONAS_DIR = join(PLUGIN_DIR, "personas");
export const DEFAULT_SCRIPTS_DIR = join(PLUGIN_DIR, "scripts");

// --- Consumer project root ---------------------------------------------------
// Resolution order:
//   1. KANTOKU_PROJECT_ROOT env (explicit override — used by tests and any host
//      that wants to be unambiguous).
//   2. Walk up from process.cwd() to the nearest ancestor that looks like a repo
//      root (contains `.git` or a `.kantoku/` dir). Copilot runs the extension and
//      hooks with cwd = the session's repo, so this finds the consumer repo even
//      when the engine is loaded from the plugin cache.
//   3. process.cwd() as a last resort.
function looksLikeRoot(dir) {
  return existsSync(join(dir, ".git")) || existsSync(join(dir, ".kantoku"));
}

function findProjectRoot(startDir) {
  let dir = resolve(startDir);
  const { root } = parse(dir);
  // A `.git` ancestor is the strongest signal for the consumer repo. A `.kantoku`
  // dir is a weaker fallback, and must NOT be the plugin's own bundled `.kantoku`
  // (which would wrongly point PROJECT_ROOT into the plugin cache).
  let kantokuFallback = null;
  while (true) {
    if (existsSync(join(dir, ".git"))) return dir;
    if (
      kantokuFallback === null &&
      existsSync(join(dir, ".kantoku")) &&
      join(dir, ".kantoku") !== PLUGIN_DIR
    ) {
      kantokuFallback = dir;
    }
    if (dir === root) break;
    dir = dirname(dir);
  }
  return kantokuFallback;
}

function resolveProjectRoot() {
  const env = process.env.KANTOKU_PROJECT_ROOT;
  if (env && env.trim()) return resolve(env.trim());
  return findProjectRoot(process.cwd()) || process.cwd();
}

export const PROJECT_ROOT = resolveProjectRoot();
// REPO_ROOT is the historical name for "the repo whose source we guard and whose
// gates we run" — that is exactly PROJECT_ROOT. Kept for callers.
export const REPO_ROOT = PROJECT_ROOT;

export const PROJECT_KANTOKU_DIR = join(PROJECT_ROOT, ".kantoku");
export const PROJECT_PIPELINE_PATH = join(PROJECT_KANTOKU_DIR, "pipeline.json");
export const PROJECT_PERSONAS_DIR = join(PROJECT_KANTOKU_DIR, "personas");
export const PROJECT_SCRIPTS_DIR = join(PROJECT_KANTOKU_DIR, "scripts");

// PIPELINE_PATH kept as an export for back-compat: it points at the DEFAULT
// (plugin) pipeline. The loader in pipeline.mjs decides default-vs-overlay.
export const PIPELINE_PATH = DEFAULT_PIPELINE_PATH;
export const PERSONAS_DIR = DEFAULT_PERSONAS_DIR;

// --- Run state (always project-local) ---------------------------------------
export const RUNS_DIR = join(PROJECT_KANTOKU_DIR, "runs");
export const BY_SESSION_DIR = join(RUNS_DIR, "by-session");

export function runDir(runId) {
  return join(RUNS_DIR, runId);
}
export function statePath(runId) {
  return join(runDir(runId), "state.json");
}
export function artifactsDir(runId) {
  return join(runDir(runId), "artifacts");
}

// Persona lookup is project-first: a consumer can override any persona by dropping
// `.kantoku/personas/<id>.md` in their repo; otherwise the bundled default is used.
export function personaPath(personaId) {
  const local = join(PROJECT_PERSONAS_DIR, `${personaId}.md`);
  if (existsSync(local)) return local;
  return join(DEFAULT_PERSONAS_DIR, `${personaId}.md`);
}

// Gate commands can reference a bundled script as `kantoku:<name>` instead of
// hand-rolling the same helper in every consuming repo (see `scripts/`). Lookup is
// project-first for the same reason personas are: dropping
// `.kantoku/scripts/<name>.sh` in the repo overrides the bundled one, so a project
// can special-case a helper without forking kantoku or renaming the gate.
// Returns an absolute path, or null when no such script exists.
const SCRIPT_EXTENSIONS = ["", ".sh", ".mjs", ".js"];

export function scriptPath(name) {
  // Reject traversal — `kantoku:` names address the two script dirs, nothing else.
  if (!/^[a-z0-9][a-z0-9._-]*$/i.test(name)) return null;
  for (const dir of [PROJECT_SCRIPTS_DIR, DEFAULT_SCRIPTS_DIR]) {
    for (const ext of SCRIPT_EXTENSIONS) {
      const candidate = join(dir, `${name}${ext}`);
      if (existsSync(candidate)) return candidate;
    }
  }
  return null;
}

// Resolve which pipeline.json to load. Returns { path, isProjectLocal }.
// Project-local config wins; falls back to the bundled default.
export function resolvePipelineSource() {
  if (existsSync(PROJECT_PIPELINE_PATH)) {
    return { path: PROJECT_PIPELINE_PATH, isProjectLocal: true };
  }
  return { path: DEFAULT_PIPELINE_PATH, isProjectLocal: false };
}

export function sessionPointerPath(sessionId) {
  // sessionId can contain unusual chars; encode to a safe filename.
  const safe = encodeURIComponent(String(sessionId));
  return join(BY_SESSION_DIR, `${safe}.json`);
}
