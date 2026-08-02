// Loads and validates pipeline.json, and resolves the phase order for a profile.
//
// Config resolution supports two shapes so a consuming project can customize the
// pipeline with the smallest possible file:
//
//   (a) FULL pipeline — the project `.kantoku/pipeline.json` has a `phases` ARRAY.
//       It replaces the bundled default entirely.
//
//   (b) OVERLAY — the project file has `extends` (any truthy value, conventionally
//       "kantoku:default") and `phases` is an OBJECT keyed by phase id. Each keyed
//       entry is deep-merged onto the matching default phase. A phase's `hardGate`
//       is merged, but its `commands` ARRAY is replaced wholesale (not concatenated)
//       so a project can swap in its own gate commands. `profiles`/`defaultProfile`
//       and any other top-level keys from the overlay override the default's.
//
// If no project file exists, the bundled default is loaded as-is.
import { readFileSync } from "node:fs";
import { DEFAULT_PIPELINE_PATH, personaPath, resolvePipelineSource } from "./paths.mjs";

// Cached per resolved pipeline path, not just "once". The path is root-derived
// (resolvePipelineSource -> projectPipelinePath -> projectRoot), so a host that
// corrects the project root after this module was imported must not keep being
// served the previous project's phases, gates, and editsSource flags.
let cache = null;
let cacheKey = null;

function isPlainObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

// Deep-merge overlay onto base. Arrays REPLACE (not concat). Returns a new object.
function deepMerge(base, overlay) {
  if (!isPlainObject(base) || !isPlainObject(overlay)) return overlay;
  const out = { ...base };
  for (const [k, v] of Object.entries(overlay)) {
    if (isPlainObject(v) && isPlainObject(base[k])) {
      out[k] = deepMerge(base[k], v);
    } else {
      out[k] = v; // scalars, arrays, or new keys replace
    }
  }
  return out;
}

// Apply an overlay ({ extends, phases: { <id>: {...} }, ...top-level }) onto the
// bundled default pipeline. Phases are matched by id and deep-merged in place;
// overlay phase ids not present in the default are appended.
function applyOverlay(base, overlay) {
  const merged = { ...base };
  // Top-level keys other than `phases`/`extends` override the default.
  for (const [k, v] of Object.entries(overlay)) {
    if (k === "phases" || k === "extends") continue;
    merged[k] = isPlainObject(v) && isPlainObject(base[k]) ? deepMerge(base[k], v) : v;
  }
  const phaseOverlays = overlay.phases || {};
  const seen = new Set();
  merged.phases = (base.phases || []).map((ph) => {
    seen.add(ph.id);
    return phaseOverlays[ph.id] ? deepMerge(ph, { ...phaseOverlays[ph.id], id: ph.id }) : ph;
  });
  // Allow the overlay to introduce brand-new phases (appended in declaration order).
  for (const [id, ph] of Object.entries(phaseOverlays)) {
    if (!seen.has(id)) merged.phases.push({ ...ph, id });
  }
  return merged;
}

function readJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

export function loadPipeline() {
  const { path, isProjectLocal } = resolvePipelineSource();
  if (cache && cacheKey === path) return cache;
  let p = readJson(path);

  if (isProjectLocal && !Array.isArray(p.phases)) {
    // Overlay mode: `phases` is an object keyed by id (or absent). Merge onto default.
    const base = readJson(DEFAULT_PIPELINE_PATH);
    p = applyOverlay(base, p);
  }
  // Otherwise `p` is a full pipeline (bundled default, or a project file that
  // supplied a complete `phases` array) — used as-is.

  validate(p);
  cache = p;
  cacheKey = path;
  return p;
}

// Test/introspection helper: force reload on next loadPipeline().
export function clearPipelineCache() {
  cache = null;
  cacheKey = null;
}

function validate(p) {
  if (!Array.isArray(p.phases) || p.phases.length === 0) {
    throw new Error("pipeline.json: phases must be a non-empty array");
  }
  const ids = new Set();
  for (const ph of p.phases) {
    if (!ph.id) throw new Error("pipeline.json: a phase is missing an id");
    if (ids.has(ph.id)) throw new Error(`pipeline.json: duplicate phase id ${ph.id}`);
    ids.add(ph.id);
    if (!ph.persona) throw new Error(`pipeline.json: phase ${ph.id} missing persona`);
  }
  for (const ph of p.phases) {
    for (const t of ph.revertableTo || []) {
      if (!ids.has(t)) {
        throw new Error(`pipeline.json: phase ${ph.id} revertableTo unknown phase ${t}`);
      }
    }
  }
  if (p.profiles) {
    for (const [name, prof] of Object.entries(p.profiles)) {
      for (const s of prof.skipPhases || []) {
        if (!ids.has(s)) throw new Error(`pipeline.json: profile ${name} skips unknown phase ${s}`);
      }
      for (const a of prof.extraApprovals || []) {
        if (!ids.has(a)) throw new Error(`pipeline.json: profile ${name} extraApproval unknown phase ${a}`);
      }
    }
  }
}

export function getProfile(pipeline, profileName) {
  const name = profileName || pipeline.defaultProfile || "standard";
  const prof = (pipeline.profiles || {})[name];
  if (!prof) {
    const known = Object.keys(pipeline.profiles || {}).join(", ");
    throw new Error(`Unknown profile "${name}". Known profiles: ${known || "(none)"}`);
  }
  return { name, ...prof };
}

// Ordered list of phase ids that apply for a profile (skipPhases removed).
export function phaseOrder(pipeline, profile) {
  const skip = new Set((profile && profile.skipPhases) || []);
  return pipeline.phases.filter((ph) => !skip.has(ph.id)).map((ph) => ph.id);
}

export function getPhase(pipeline, phaseId) {
  return pipeline.phases.find((ph) => ph.id === phaseId) || null;
}

// True if this phase requires a human-approval gate under the given profile.
export function approvalGateFor(pipeline, profile, phaseId) {
  const ph = getPhase(pipeline, phaseId);
  if (!ph) return null;
  if (ph.humanApproval) return ph.humanApproval;
  if (profile && (profile.extraApprovals || []).includes(phaseId)) {
    return `${phaseId}-approval`;
  }
  return null;
}

export function personaFor(pipeline, phaseId) {
  const ph = getPhase(pipeline, phaseId);
  return ph ? ph.persona : null;
}

export function readPersona(personaId) {
  try {
    return readFileSync(personaPath(personaId), "utf8");
  } catch {
    return `(persona template "${personaId}" not found)`;
  }
}
