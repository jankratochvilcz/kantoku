// Builds the instruction text the conductor hands back to Copilot for the active
// phase, plus the terse "what's blocking you" reason used by the agentStop hook.
import { getPhase, approvalGateFor, readPersona, getProfile } from "./pipeline.mjs";
import { artifactsDir } from "./store.mjs";

function gateSummary(phase) {
  const g = phase.hardGate || {};
  const parts = [];
  if (g.allPriorGatesGreen) parts.push("all earlier phase gates must be green");
  for (const c of g.commands || []) parts.push(`\`${c.run.join(" ")}\` in ${c.cwd || "."} exits 0`);
  if (g.artifact) {
    parts.push(
      `artifact \`${g.artifact.file}\` exists with sections: ${(g.artifact.requiredSections || [])
        .map((s) => `“${s}”`)
        .join(", ")}` + (g.artifact.minChars ? ` (≥ ${g.artifact.minChars} chars)` : "")
    );
  }
  return parts.length ? parts.map((p) => `  - ${p}`).join("\n") : "  - (none)";
}

// Full instruction block for the active phase.
export function renderPhaseInstruction(pipeline, state) {
  const phase = getPhase(pipeline, state.currentPhase);
  const profile = getProfile(pipeline, state.profile);
  const approval = approvalGateFor(pipeline, profile, phase.id);
  const artDir = artifactsDir(state.runId);
  const persona = readPersona(phase.persona);

  const produces = phase.produces
    ? `Write your deliverable to: ${artDir}/${phase.produces}`
    : "This phase produces code, not a document artifact.";

  const judgments = (phase.judgmentGate || [])
    .map((j, i) => `  ${i + 1}. ${j}`)
    .join("\n");

  const pending = state.pendingApproval
    ? `\n\n⛔ HUMAN APPROVAL PENDING: gate “${state.pendingApproval.gate}”. Present what will happen and wait for the human. Once they approve, call:\n   workflow_approve(run_id="${state.runId}", gate="${state.pendingApproval.gate}", decision="approve")`
    : "";

  const lastFeedback = latestFeedback(state, phase.id);

  return [
    `# Kantoku run ${state.runId}`,
    `Original request: ${state.request}`,
    `Profile: ${profile.name}`,
    ``,
    `## Active phase: ${phase.id} — ${phase.title}`,
    `Edits to source code are ${phase.editsSource ? "ALLOWED" : "BLOCKED"} in this phase.`,
    ``,
    `### Persona instructions`,
    persona.trim(),
    ``,
    `### Deliverable`,
    produces,
    ``,
    `### Hard gate (deterministic — enforced, cannot be skipped)`,
    gateSummary(phase),
    ``,
    `### Judgment checklist (you must attest each is met to advance)`,
    judgments || "  (none)",
    approval ? `\n### Human approval\nThis phase ends with human-approval gate “${approval}”.` : "",
    lastFeedback ? `\n### Reviewer feedback to address\n${lastFeedback}` : "",
    pending,
    ``,
    `### How to advance`,
    `When done, call:`,
    `  workflow_submit(run_id="${state.runId}", phase="${phase.id}", evidence={`,
    `    "judgments": { ${(phase.judgmentGate || [])
      .map((_, i) => `"${i + 1}": { "met": true, "note": "…" }`)
      .join(", ")} },`,
    `    "artifactsWritten": [${phase.produces ? `"${phase.produces}"` : ""}]`,
    `  })`,
    `To send the run BACK (e.g. the spec is wrong), add: "route": "revert", "revertTo": "<phase-id>", "reason": "…".`,
    phase.revertableTo && phase.revertableTo.length
      ? `Revertable to: ${phase.revertableTo.join(", ")}.`
      : `This phase cannot revert.`,
  ]
    .filter((l) => l !== null && l !== undefined)
    .join("\n");
}

function latestFeedback(state, phaseId) {
  const ph = state.phases[phaseId];
  if (!ph || !ph.feedback || !ph.feedback.length) return "";
  return ph.feedback.slice(-3).map((f) => `- ${f}`).join("\n");
}

// Terse reason string for the agentStop hook block decision.
export function renderBlockReason(pipeline, state) {
  const phase = getPhase(pipeline, state.currentPhase);
  if (state.status === "awaiting_gate") {
    const ph = state.phases[state.currentPhase];
    const failed = (ph && ph.hardGate && ph.hardGate.checks || [])
      .filter((c) => !c.passed)
      .map((c) => `${c.label}: ${c.detail.split("\n")[0]}`);
    return (
      `kantoku: phase “${state.currentPhase}” hard gate is RED. Fix it, then re-submit.\n` +
      (failed.length ? `Failing: ${failed.join(" | ")}\n` : "") +
      `Call workflow_status(run_id="${state.runId}") for full instructions.`
    );
  }
  return (
    `kantoku: run ${state.runId} is in phase “${state.currentPhase}” and not complete. ` +
    `Do the phase work and call workflow_submit, or workflow_status(run_id="${state.runId}") to see exactly what's required. ` +
    `You cannot end the turn while a phase is unfinished.`
  );
}

export { gateSummary };
