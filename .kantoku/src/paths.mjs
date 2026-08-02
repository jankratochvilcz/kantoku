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
//   project root — the CONSUMER repository the user is working in. This is where
//                  source lives, where gate commands run, where project-local
//                  config (`.kantoku/pipeline.json`, `.kantoku/personas/*`) is read
//                  from, and where run state is written (`.kantoku/runs/`).
//
// When kantoku is copied into a repo (self-host), PLUGIN_DIR and
// <project root>/.kantoku are the SAME directory, so behaviour is unchanged.
// When installed as a plugin, PLUGIN_DIR lives in the plugin cache while the
// project root is the user's repo — config + runs correctly stay project-local.
//
// The project root is resolved LAZILY, never at module load: the Copilot extension
// imports the conductor (→ this file) long before the host says which repo it is
// serving, so a load-time constant could only ever be a guess.
import { fileURLToPath } from "node:url";
import { dirname, resolve, join, parse, sep } from "node:path";
import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";

const SRC_DIR = dirname(fileURLToPath(import.meta.url));

// --- Bundled engine / default config (from import.meta, never cwd) -----------
export const PLUGIN_DIR = resolve(SRC_DIR, "..");
export const HARNESS_DIR = PLUGIN_DIR; // back-compat alias
export const DEFAULT_PIPELINE_PATH = join(PLUGIN_DIR, "pipeline.json");
export const DEFAULT_PERSONAS_DIR = join(PLUGIN_DIR, "personas");
export const DEFAULT_SCRIPTS_DIR = join(PLUGIN_DIR, "scripts");

// PIPELINE_PATH kept as an export for back-compat: it points at the DEFAULT
// (plugin) pipeline. The loader in pipeline.mjs decides default-vs-overlay.
export const PIPELINE_PATH = DEFAULT_PIPELINE_PATH;
export const PERSONAS_DIR = DEFAULT_PERSONAS_DIR;

// --- Consumer project root ---------------------------------------------------
// Order: KANTOKU_PROJECT_ROOT env → host pin → guarded cwd walk-up → throw.
// The contract is documented in .kantoku/README.md §"Two ways it runs"; keep the
// two in sync. The one invariant not to re-break: there is NO process.cwd()
// fallback. That fallback is what let kantoku adopt the extension host's cwd
// (`~/.copilot`) as "the repo", which silently misdirected gate commands,
// disabled out-of-phase edit blocking, and split run state from the hooks.

export class KantokuProjectRootError extends Error {
  constructor(tried) {
    super(
      "kantoku: could not determine the project root.\n" +
        tried.map((t) => `  - ${t}`).join("\n") +
        "\n\nSet KANTOKU_PROJECT_ROOT to the absolute path of your repository, " +
        "or run kantoku from inside it.",
    );
    this.name = "KantokuProjectRootError";
    this.tried = tried;
  }
}

function isDir(p) {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function isInside(child, parent) {
  return child === parent || child.startsWith(parent + sep);
}

// Directories that can never be a user's project. Returns null when acceptable,
// otherwise the reason. This is what makes the cwd walk-up safe: starting at
// `~/.copilot` it would otherwise reach `$HOME` on step two and adopt a dotfiles repo.
export function projectRootRejection(dir) {
  const abs = resolve(dir);

  if (!existsSync(abs)) return `does not exist: ${abs}`;
  if (!isDir(abs)) return `is not a directory: ${abs}`;
  if (abs === parse(abs).root) return `is the filesystem root: ${abs}`;
  if (abs === resolve(homedir())) return `is the home directory itself: ${abs}`;

  // The extension host's cwd lives here. The segment test covers `~/.copilot` and
  // anything under it; COPILOT_HOME additionally covers a relocated home whose
  // directory isn't named `.copilot`.
  if (abs.split(sep).includes(".copilot")) return `is inside the Copilot home: ${abs}`;
  const relocated = process.env.COPILOT_HOME && resolve(process.env.COPILOT_HOME);
  if (relocated && isInside(abs, relocated)) {
    return `is inside the Copilot home (${relocated}): ${abs}`;
  }

  // kantoku's own bundled engine. In plugin layout this is a checkout that may
  // carry its own `.git`; adopting it would make kantoku manage itself.
  if (isInside(abs, PLUGIN_DIR)) return `is inside kantoku's own engine dir (${PLUGIN_DIR}): ${abs}`;

  return null;
}

export function isPlausibleProjectRoot(dir) {
  return projectRootRejection(dir) === null;
}

function findProjectRoot(startDir) {
  let dir = resolve(startDir);
  const { root } = parse(dir);
  // A `.git` ancestor is the strongest signal for the consumer repo. A `.kantoku`
  // dir is a weaker fallback, and must NOT be the plugin's own bundled `.kantoku`
  // (which would wrongly point the project root into the plugin cache).
  let kantokuFallback = null;
  while (true) {
    // `.git` is a directory in a normal clone and a FILE in a worktree — existsSync
    // covers both.
    if (existsSync(join(dir, ".git")) && isPlausibleProjectRoot(dir)) return dir;
    if (
      kantokuFallback === null &&
      existsSync(join(dir, ".kantoku")) &&
      join(dir, ".kantoku") !== PLUGIN_DIR &&
      isPlausibleProjectRoot(dir)
    ) {
      kantokuFallback = dir;
    }
    if (dir === root) break;
    dir = dirname(dir);
  }
  return kantokuFallback;
}

let pinnedRoot = null;
let pinRejection = null;
let cached = null;

// Pin the project root, from the session working directory the host knows.
// Returns true when accepted; deliberately does NOT throw, because callers pass
// speculative candidates and a rejection is a normal outcome.
export function setProjectRoot(dir) {
  if (dir === null || dir === undefined || String(dir).trim() === "") return false;
  const abs = resolve(String(dir).trim());
  const rejection = projectRootRejection(abs);
  if (rejection) {
    pinRejection = rejection;
    return false;
  }
  pinnedRoot = abs;
  pinRejection = null;
  cached = null; // a later, better signal must be able to correct an earlier guess
  return true;
}

// Test seam: forget the pin and the memoised resolution.
export function resetProjectRoot() {
  pinnedRoot = null;
  pinRejection = null;
  cached = null;
}

function resolveProjectRoot() {
  const tried = [];

  const env = process.env.KANTOKU_PROJECT_ROOT;
  if (env && env.trim()) {
    // Obeyed verbatim: an explicit override must work even for layouts the
    // plausibility guard would refuse.
    return { root: resolve(env.trim()), source: "env" };
  }
  tried.push("KANTOKU_PROJECT_ROOT is not set");

  if (pinnedRoot) return { root: pinnedRoot, source: "host-pin" };
  tried.push(
    pinRejection
      ? `the host-supplied path was rejected because it ${pinRejection}`
      : "no host (Copilot extension or hook) supplied a working directory",
  );

  const cwd = process.cwd();
  const found = findProjectRoot(cwd);
  if (found) return { root: found, source: "cwd-walkup" };
  tried.push(`no ancestor of the current directory (${cwd}) contains .git or a project .kantoku/`);

  throw new KantokuProjectRootError(tried);
}

// The resolved project root. Throws KantokuProjectRootError when it cannot be
// determined — see the note above on why guessing is worse than failing.
export function projectRoot() {
  if (!cached) cached = resolveProjectRoot();
  return cached.root;
}

// Non-throwing view of the resolution, for logging and diagnostics.
// → { root: string, source: "env"|"host-pin"|"cwd-walkup" }
// → { root: null, source: "unresolved", error: string }
export function projectRootInfo() {
  try {
    if (!cached) cached = resolveProjectRoot();
    return { root: cached.root, source: cached.source };
  } catch (err) {
    return {
      root: null,
      source: "unresolved",
      error: String(err && err.message ? err.message : err),
    };
  }
}

// repoRoot is the historical name for "the repo whose source we guard and whose
// gates we run" — that is exactly the project root. Kept for callers.
export function repoRoot() {
  return projectRoot();
}

export function projectKantokuDir() {
  return join(projectRoot(), ".kantoku");
}
export function projectPipelinePath() {
  return join(projectKantokuDir(), "pipeline.json");
}
export function projectPersonasDir() {
  return join(projectKantokuDir(), "personas");
}
export function projectScriptsDir() {
  return join(projectKantokuDir(), "scripts");
}

// --- Run state (always project-local) ---------------------------------------
export function runsDir() {
  return join(projectKantokuDir(), "runs");
}
export function bySessionDir() {
  return join(runsDir(), "by-session");
}

export function runDir(runId) {
  return join(runsDir(), runId);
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
  const local = join(projectPersonasDir(), `${personaId}.md`);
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
  for (const dir of [projectScriptsDir(), DEFAULT_SCRIPTS_DIR]) {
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
  const local = projectPipelinePath();
  if (existsSync(local)) {
    return { path: local, isProjectLocal: true };
  }
  return { path: DEFAULT_PIPELINE_PATH, isProjectLocal: false };
}

export function sessionPointerPath(sessionId) {
  // sessionId can contain unusual chars; encode to a safe filename.
  const safe = encodeURIComponent(String(sessionId));
  return join(bySessionDir(), `${safe}.json`);
}
