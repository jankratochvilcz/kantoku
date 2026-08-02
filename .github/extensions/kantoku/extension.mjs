// Extension: kantoku
//
// Exposes the coarse `workflow_*` flow tools that let Copilot drive the
// deterministic engineering conductor (.kantoku/src/conductor.mjs). ONLY the
// flow is exposed — there are no per-persona tools — so phases cannot be skipped.
// The real enforcement (block turn-end until the gate is green; reject out-of-phase
// source edits) lives in the git-committed JSON hooks under .github/hooks/, which
// read the SAME on-disk run state. This extension is the ergonomic front door; the
// hooks are the guarantee, so enforcement survives even if this extension fails to
// load.
//
// Handlers resolve the active run from invocation.sessionId, so the model does not
// have to track run ids. run_id is accepted as an optional override.

import { joinSession } from "@github/copilot-sdk/extension";

const conductorUrl = new URL(
  "../../../.kantoku/src/conductor.mjs",
  import.meta.url,
);
const C = await import(conductorUrl.href);

// --- project root -----------------------------------------------------------
// The conductor is imported at module load, long before the host tells us which
// session (and therefore which repository) we are serving. paths.mjs resolves the
// project root lazily for exactly that reason; our job is to hand it the real one
// as soon as we learn it, from whichever source speaks first.
//
// Sources, in order of reliability:
//   1. input.workingDirectory — declared on the SDK's BaseHookInput, so it is
//      present on EVERY hook input. This is the primary signal.
//   2. session.rpc.workspaces.getWorkspace() → git_root ?? cwd. An on-demand
//      query, so it works even before any hook fires. @experimental, hence
//      best-effort only.
//
// Deliberately NOT used: the `path` field of getWorkspace() and
// session.workspacePath (both are the session-state dir, not the repo), and
// EXTENSION_PATH (in plugin layout it resolves inside the plugin cache). paths.mjs
// would reject all three anyway; not consulting them keeps the intent legible.
let sessionRef = null;

async function ensureProjectRoot(input) {
  // Only an explicit env override or a host pin is authoritative. A cwd walk-up
  // that happened to succeed must NOT short-circuit this: the extension host's
  // cwd can sit inside a different repo than the one the session serves (git
  // worktrees, `copilot` launched from elsewhere), and projectRootInfo() memoises
  // whatever it finds. Returning early on that guess would make the host signal
  // unreachable forever, since only setProjectRoot() clears the memo.
  const source = C.projectRootInfo().source;
  if (source === "env" || source === "host-pin") return;

  if (input && C.setProjectRoot(input.workingDirectory)) return;

  try {
    const res = await sessionRef?.rpc?.workspaces?.getWorkspace();
    const ws = res && res.workspace;
    if (ws && (C.setProjectRoot(ws.git_root) || C.setProjectRoot(ws.cwd))) return;
  } catch {
    /* @experimental and absent on remote sessions — never required */
  }
}

function toResult(res) {
  const text = typeof res === "string" ? res : JSON.stringify(res, null, 2);
  const ok = res && typeof res === "object" ? res.ok !== false : true;
  return { textResultForLlm: text, resultType: ok ? "success" : "failure" };
}

function guard(fn) {
  return async (args, invocation) => {
    try {
      // A tool call can arrive before any hook has fired; resolve lazily here too
      // rather than letting the conductor fall back to a guess.
      await ensureProjectRoot(null);
      const sessionId = invocation && invocation.sessionId;
      return toResult(await fn(args || {}, sessionId));
    } catch (err) {
      return {
        textResultForLlm: `kantoku error: ${String(err && err.message ? err.message : err)}`,
        resultType: "failure",
      };
    }
  };
}

const session = await joinSession({
  hooks: {
    onSessionStart: async (input) => {
      await ensureProjectRoot(input);
      return {
        additionalContext:
          "A deterministic engineering harness (.kantoku) is available. For any real " +
          "feature/bugfix/deploy request, route the work through it: call workflow_start with the " +
          "user's request to begin the gate-enforced pipeline (product → architecture → implementation " +
          "→ devops → accept). See the `kantoku` skill. Casual questions do not need a run.",
      };
    },
    onUserPromptSubmitted: async (input, invocation) => {
      await ensureProjectRoot(input);
      try {
        const st = C.status({ sessionId: invocation && invocation.sessionId });
        if (!st.ok) return; // no active run — don't nag
        return {
          additionalContext:
            `[kantoku] Active run ${st.runId} is in phase "${st.currentPhase}" (status: ${st.status}). ` +
            `You must progress it via the workflow_* tools; out-of-phase source edits are blocked and you ` +
            `cannot end the turn while a phase gate is red. Call workflow_status for the exact requirements.`,
        };
      } catch {
        /* never break prompt submission */
      }
    },
  },
  tools: [
    {
      name: "workflow_start",
      description:
        "Begin a deterministic, gate-enforced engineering run for a feature/bugfix/deploy request. " +
        "Kicks off the pipeline (product → architecture → implementation → devops → accept) with hard " +
        "gates the run cannot skip. Returns the first phase's persona instructions and gate requirements. " +
        "Call this at the START of real engineering work, before editing anything.",
      parameters: {
        type: "object",
        properties: {
          request: { type: "string", description: "What the user wants built/fixed/shipped, in their words." },
          profile: {
            type: "string",
            description: "Pipeline profile: 'standard' (default), 'high-risk' (adds architecture approval), or 'spike' (skips devops).",
          },
        },
        required: ["request"],
      },
      handler: guard((args, sessionId) => C.start({ sessionId, request: args.request, profile: args.profile })),
    },
    {
      name: "workflow_status",
      description:
        "Get the active run's current phase, status, gate requirements, and full persona instructions. " +
        "Call this whenever you're unsure what the harness expects next, or after being blocked from ending a turn.",
      parameters: {
        type: "object",
        properties: { run_id: { type: "string", description: "Optional run id; defaults to this session's active run." } },
      },
      handler: guard((args, sessionId) => C.status({ sessionId, runId: args.run_id })),
    },
    {
      name: "workflow_submit",
      description:
        "Submit the current phase for advancement. The conductor runs the phase's HARD GATE (artifact section " +
        "checks and/or lint/type-check/test/build commands) deterministically; if it is red you stay in the phase. " +
        "You must also attest every judgment-checklist item as met. To send the run BACK to an earlier phase, pass " +
        "evidence.route='revert' with evidence.revertTo set to an allowed phase and a reason.",
      parameters: {
        type: "object",
        properties: {
          run_id: { type: "string", description: "Optional run id; defaults to this session's active run." },
          phase: { type: "string", description: "The phase you are submitting; defaults to the active phase." },
          evidence: {
            type: "object",
            description:
              "{ judgments: { '1': { met: true, note: '...' }, ... }, artifactsWritten: ['file.md'], " +
              "route?: 'advance'|'revert', revertTo?: '<phase-id>', reason?: '...' }",
          },
        },
      },
      handler: guard((args, sessionId) =>
        C.submit({ sessionId, runId: args.run_id, phase: args.phase, evidence: args.evidence }),
      ),
    },
    {
      name: "workflow_approve",
      description:
        "Record a HUMAN's decision on a pending approval gate (product-spec, commit-push, prod-deploy, or a " +
        "profile-added gate). Only call this after the human has actually approved/rejected — never approve on " +
        "their behalf. 'approve' advances the run; 'reject' sends the phase back for revision with your feedback.",
      parameters: {
        type: "object",
        properties: {
          run_id: { type: "string", description: "Optional run id; defaults to this session's active run." },
          gate: { type: "string", description: "The pending gate label (from workflow_status)." },
          decision: { type: "string", enum: ["approve", "reject"], description: "The human's decision." },
          feedback: { type: "string", description: "Human feedback, especially on rejection." },
        },
        required: ["decision"],
      },
      handler: guard((args, sessionId) =>
        C.approve({ sessionId, runId: args.run_id, gate: args.gate, decision: args.decision, feedback: args.feedback }),
      ),
    },
    {
      name: "workflow_result",
      description: "Get the full run report: request, per-phase status, artifacts, and history. Use at the end or to audit a run.",
      parameters: {
        type: "object",
        properties: { run_id: { type: "string", description: "Optional run id; defaults to this session's active run." } },
      },
      handler: guard((args, sessionId) => C.result({ sessionId, runId: args.run_id })),
    },
    {
      name: "workflow_cancel",
      description: "Cancel the active run (terminal). Use only when the human explicitly abandons the work.",
      parameters: {
        type: "object",
        properties: { run_id: { type: "string", description: "Optional run id; defaults to this session's active run." } },
      },
      handler: guard((args, sessionId) => C.cancel({ sessionId, runId: args.run_id })),
    },
  ],
});

// Report where run state will go and how we worked that out. The original
// root-resolution bug was invisible precisely because nothing logged this.
sessionRef = session;
await ensureProjectRoot(null);
const rootInfo = C.projectRootInfo();
await session.log("kantoku extension loaded (tools: workflow_start/status/submit/approve/result/cancel)");
await session.log(
  rootInfo.root
    ? `kantoku project root: ${rootInfo.root} (source: ${rootInfo.source})`
    : `kantoku project root: UNRESOLVED — workflow_* tools will fail until it is known. ${rootInfo.error}`,
);
