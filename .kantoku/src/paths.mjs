// Path resolution for kantoku. Everything resolves from this file's
// location (import.meta.url), never from process.cwd() — hooks and the extension
// run with unpredictable working directories.
import { fileURLToPath } from "node:url";
import { dirname, resolve, join } from "node:path";

const SRC_DIR = dirname(fileURLToPath(import.meta.url));
export const HARNESS_DIR = resolve(SRC_DIR, "..");
export const REPO_ROOT = resolve(HARNESS_DIR, "..");

export const PIPELINE_PATH = join(HARNESS_DIR, "pipeline.json");
export const PERSONAS_DIR = join(HARNESS_DIR, "personas");
export const RUNS_DIR = join(HARNESS_DIR, "runs");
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
export function personaPath(personaId) {
  return join(PERSONAS_DIR, `${personaId}.md`);
}
export function sessionPointerPath(sessionId) {
  // sessionId can contain unusual chars; encode to a safe filename.
  const safe = encodeURIComponent(String(sessionId));
  return join(BY_SESSION_DIR, `${safe}.json`);
}
