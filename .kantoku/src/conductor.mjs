// The conductor: the deterministic state machine. Copilot drives it through the
// workflow_* tools; hooks enforce it. No LLM logic lives here — only phase order,
// gates, HITL approvals, and Project-Manager revert routing.
import { resolve, sep, basename } from "node:path";
import {
  loadPipeline,
  getProfile,
  phaseOrder,
  getPhase,
  approvalGateFor,
} from "./pipeline.mjs";
import {
  createRun,
  loadRun,
  saveRun,
  newRunId,
  activeRunForSession,
  clearActiveRun,
  isTerminal,
  artifactsDir,
} from "./store.mjs";
import { runsDir, repoRoot, projectRootInfo, setProjectRoot } from "./paths.mjs";
import { runHardGate } from "./gates.mjs";
import { renderPhaseInstruction, renderBlockReason } from "./render.mjs";

function nowHistory(state, event, extra = {}) {
  state.history.push({ at: new Date().toISOString(), event, ...extra });
}

function freshPhaseState() {
  return { status: "pending", attempts: 0, hardGate: null, judgments: {}, artifacts: [], feedback: [] };
}

function resolveRun({ sessionId, runId }) {
  if (runId) {
    const s = loadRun(runId);
    return s || null;
  }
  if (sessionId) return activeRunForSession(sessionId);
  return null;
}

// ---- lifecycle -----------------------------------------------------------

export function start({ sessionId, request, profile } = {}) {
  const pipeline = loadPipeline();
  if (!request || !String(request).trim()) {
    return { ok: false, error: "start requires a non-empty request describing what to build." };
  }
  const prof = getProfile(pipeline, profile);
  const order = phaseOrder(pipeline, prof);
  const runId = newRunId();
  const state = {
    runId,
    sessionId: sessionId || null,
    request: String(request).trim(),
    profile: prof.name,
    status: "running",
    currentPhase: order[0],
    order,
    pendingApproval: null,
    phases: Object.fromEntries(order.map((id) => [id, freshPhaseState()])),
    history: [],
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  state.phases[order[0]].status = "in_progress";
  nowHistory(state, "start", { profile: prof.name });
  createRun(state);
  return { ok: true, runId, phase: state.currentPhase, instruction: renderPhaseInstruction(pipeline, state) };
}

export function status({ sessionId, runId } = {}) {
  const pipeline = loadPipeline();
  const state = resolveRun({ sessionId, runId });
  if (!state) return { ok: false, error: "No active run for this session. Call workflow_start to begin." };
  return {
    ok: true,
    runId: state.runId,
    status: state.status,
    currentPhase: state.currentPhase,
    order: state.order,
    pendingApproval: state.pendingApproval,
    // Where run state lives and gate commands run, plus how we worked that out.
    // Surfaced so a wrong root is visible at a glance instead of silently
    // misdirecting every gate.
    projectRoot: projectRootInfo(),
    phases: summarizePhases(state),
    instruction: isTerminal(state.status) ? null : renderPhaseInstruction(pipeline, state),
  };
}

export function submit({ sessionId, runId, phase, evidence } = {}) {
  const pipeline = loadPipeline();
  const state = resolveRun({ sessionId, runId });
  if (!state) return { ok: false, error: "No active run. Call workflow_start first." };
  if (isTerminal(state.status)) return { ok: false, error: `Run is ${state.status}; nothing to submit.` };
  if (state.pendingApproval) {
    return {
      ok: false,
      error: `Run is awaiting human approval for gate "${state.pendingApproval.gate}". Call workflow_approve, not workflow_submit.`,
    };
  }
  const phaseId = phase || state.currentPhase;
  if (phaseId !== state.currentPhase) {
    return { ok: false, error: `"${phaseId}" is not the active phase. The active phase is "${state.currentPhase}".` };
  }
  const phaseDef = getPhase(pipeline, phaseId);
  evidence = evidence || {};

  // --- revert routing (Project-Manager escape hatch) ---
  if (evidence.route === "revert") {
    const target = evidence.revertTo;
    if (!(phaseDef.revertableTo || []).includes(target)) {
      return {
        ok: false,
        error: `Cannot revert "${phaseId}" to "${target}". Allowed: ${(phaseDef.revertableTo || []).join(", ") || "(none)"}.`,
      };
    }
    const reason = evidence.reason || "(no reason given)";
    const ti = state.order.indexOf(target);
    const ci = state.order.indexOf(phaseId);
    for (let i = ti; i <= ci; i++) {
      const id = state.order[i];
      state.phases[id].status = i === ti ? "in_progress" : "pending";
    }
    state.phases[target].feedback.push(`Reverted from "${phaseId}": ${reason}`);
    state.currentPhase = target;
    state.status = "running";
    state.pendingApproval = null;
    nowHistory(state, "revert", { from: phaseId, to: target, reason });
    saveRun(state);
    return { ok: true, reverted: true, to: target, instruction: renderPhaseInstruction(pipeline, state) };
  }

  // --- advance attempt: hard gate first ---
  const ph = state.phases[phaseId];
  ph.attempts += 1;
  const gate = runHardGate(pipeline, state, phaseDef);
  ph.hardGate = gate;
  if (!gate.passed) {
    state.status = "awaiting_gate";
    nowHistory(state, "gate_failed", { phase: phaseId, attempt: ph.attempts });
    saveRun(state);
    return {
      ok: false,
      gate: "red",
      failing: gate.checks.filter((c) => !c.passed),
      message: `Hard gate for "${phaseId}" is RED. Fix the failing checks and submit again.`,
      instruction: renderPhaseInstruction(pipeline, state),
    };
  }

  // --- judgment gate: every checklist item must be attested met ---
  const items = phaseDef.judgmentGate || [];
  const judgments = evidence.judgments || {};
  const unmet = [];
  items.forEach((text, i) => {
    const key = String(i + 1);
    const j = judgments[key] || judgments[text];
    if (!j || j.met !== true) unmet.push({ index: i + 1, criterion: text });
  });
  if (unmet.length) {
    state.status = "running";
    saveRun(state);
    return {
      ok: false,
      judgmentsIncomplete: unmet,
      message: `Hard gate passed, but ${unmet.length} judgment item(s) are not attested as met. Address them and re-submit with judgments.`,
    };
  }

  ph.judgments = judgments;
  ph.artifacts = evidence.artifactsWritten || [];
  ph.status = "gate_passed";
  state.status = "running";
  nowHistory(state, "gate_passed", { phase: phaseId, attempt: ph.attempts });

  const prof = getProfile(pipeline, state.profile);
  const approvalGate = approvalGateFor(pipeline, prof, phaseId);
  if (approvalGate) {
    state.pendingApproval = { gate: approvalGate, phase: phaseId };
    state.status = "awaiting_human_approval";
    nowHistory(state, "awaiting_approval", { gate: approvalGate, phase: phaseId });
    saveRun(state);
    return {
      ok: true,
      awaitingApproval: approvalGate,
      message: `Phase "${phaseId}" gate is green. HUMAN APPROVAL required for gate "${approvalGate}" before proceeding. Present what will happen and wait; then call workflow_approve.`,
      instruction: renderPhaseInstruction(pipeline, state),
    };
  }

  return advance(pipeline, state, phaseId);
}

export function approve({ sessionId, runId, gate, decision, feedback } = {}) {
  const pipeline = loadPipeline();
  const state = resolveRun({ sessionId, runId });
  if (!state) return { ok: false, error: "No active run." };
  if (!state.pendingApproval) return { ok: false, error: "No approval is pending for this run." };
  if (gate && gate !== state.pendingApproval.gate) {
    return { ok: false, error: `Pending gate is "${state.pendingApproval.gate}", not "${gate}".` };
  }
  const phaseId = state.pendingApproval.phase;
  const dec = String(decision || "").toLowerCase();
  if (dec === "approve" || dec === "approved" || dec === "yes") {
    state.phases[phaseId].status = "approved";
    state.pendingApproval = null;
    nowHistory(state, "approved", { gate, phase: phaseId });
    return advance(pipeline, state, phaseId);
  }
  // rejection → back into the same phase to revise
  state.pendingApproval = null;
  state.phases[phaseId].status = "in_progress";
  state.status = "running";
  if (feedback) state.phases[phaseId].feedback.push(`Approval rejected: ${feedback}`);
  nowHistory(state, "approval_rejected", { gate, phase: phaseId, feedback: feedback || null });
  saveRun(state);
  return {
    ok: true,
    rejected: true,
    message: `Approval rejected for "${phaseId}". Address the feedback and re-submit the phase.`,
    instruction: renderPhaseInstruction(pipeline, state),
  };
}

function advance(pipeline, state, fromPhaseId) {
  const idx = state.order.indexOf(fromPhaseId);
  const nextId = state.order[idx + 1];
  if (!nextId) {
    state.status = "done";
    nowHistory(state, "done");
    saveRun(state);
    if (state.sessionId) clearActiveRun(state.sessionId);
    return { ok: true, done: true, message: "All phases complete. Run is DONE.", result: result({ runId: state.runId }) };
  }
  state.currentPhase = nextId;
  state.phases[nextId].status = "in_progress";
  // Reset run status to "running". Critical after an approval: submit() set the
  // run to "awaiting_human_approval" and approve() calls advance() without
  // clearing it. Without this, the next active phase runs while decideAgentStop
  // still sees "awaiting_human_approval" and refuses to block turn-end — a hole
  // in the no-drift guarantee.
  state.status = "running";
  nowHistory(state, "advance", { to: nextId });
  saveRun(state);
  return { ok: true, advancedTo: nextId, instruction: renderPhaseInstruction(pipeline, state) };
}

export function cancel({ sessionId, runId } = {}) {
  const state = resolveRun({ sessionId, runId });
  if (!state) return { ok: false, error: "No active run to cancel." };
  state.status = "cancelled";
  nowHistory(state, "cancelled");
  saveRun(state);
  if (state.sessionId) clearActiveRun(state.sessionId);
  return { ok: true, cancelled: true, runId: state.runId };
}

export function result({ sessionId, runId } = {}) {
  const state = resolveRun({ sessionId, runId });
  if (!state) return { ok: false, error: "No run found." };
  return {
    ok: true,
    runId: state.runId,
    status: state.status,
    request: state.request,
    profile: state.profile,
    artifactsDir: artifactsDir(state.runId),
    phases: summarizePhases(state),
    history: state.history,
  };
}

function summarizePhases(state) {
  return state.order.map((id) => {
    const p = state.phases[id];
    return {
      phase: id,
      status: p.status,
      attempts: p.attempts,
      hardGate: p.hardGate ? { passed: p.hardGate.passed } : null,
      artifacts: p.artifacts,
    };
  });
}

// ---- hook decision helpers ----------------------------------------------

export function decideAgentStop({ sessionId } = {}) {
  const pipeline = loadPipeline();
  const state = activeRunForSession(sessionId);
  if (!state) return { block: false };
  if (isTerminal(state.status)) return { block: false };
  if (state.status === "awaiting_human_approval") return { block: false };
  return { block: true, reason: renderBlockReason(pipeline, state) };
}

const ALLOW_EDIT_MARKERS = ["/.copilot/session-state/", `${sep}.copilot${sep}session-state${sep}`];

export function decideEdit({ sessionId, filePath } = {}) {
  const state = activeRunForSession(sessionId);
  if (!state) return { allow: true };
  const pipeline = loadPipeline();
  const phase = getPhase(pipeline, state.currentPhase);
  if (phase && phase.editsSource) return { allow: true };
  if (!filePath) return { allow: true };

  const abs = resolve(String(filePath));
  // Resolved per call: the host may only learn the project root after import.
  const runs = runsDir();
  const runsPrefix = runs + sep;
  const repoPrefix = repoRoot() + sep;

  if (abs.startsWith(runsPrefix)) return { allow: true }; // harness artifacts/state
  if (basename(abs) === "plan.md") return { allow: true };
  if (ALLOW_EDIT_MARKERS.some((m) => abs.includes(m))) return { allow: true };
  // Everything outside the project root is scratch — session state, os.tmpdir(),
  // another checkout — and is not this run's source. Note this is decided by repo
  // membership alone: an unconditional os.tmpdir() allowance used to sit ahead of
  // this check and silently exempted every file of a repo that happened to live
  // under the temp dir, which is exactly the "enforcement quietly off" failure
  // this change exists to remove.
  if (!abs.startsWith(repoPrefix)) return { allow: true };

  return {
    allow: false,
    reason:
      `kantoku: editing source is BLOCKED during phase "${state.currentPhase}". ` +
      `Only the "implementation" phase may modify source. Do this phase's work (see workflow_status) ` +
      `and advance with workflow_submit. Artifacts under ${runs} remain writable.`,
  };
}

// Re-exported so hosts (the Copilot extension, the hook scripts) can pin the
// project root without importing paths.mjs separately — they already import this
// module, and the pin must happen before any run state is touched.
export { setProjectRoot, projectRootInfo };
