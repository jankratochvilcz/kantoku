// Loads and validates pipeline.json, and resolves the phase order for a profile.
import { readFileSync } from "node:fs";
import { PIPELINE_PATH, personaPath } from "./paths.mjs";

let cache = null;

export function loadPipeline() {
  if (cache) return cache;
  const raw = readFileSync(PIPELINE_PATH, "utf8");
  const p = JSON.parse(raw);
  validate(p);
  cache = p;
  return p;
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
