#!/usr/bin/env node
// Debug / test CLI for kantoku. Drives the conductor directly (no Copilot,
// no extension) so the state machine, gates, HITL and revert routing can be
// exercised deterministically. Also simulates the two hook decisions.
//
// Usage:
//   node .kantoku/bin/harness.mjs start "<request>" [--profile standard] [--session S]
//   node .kantoku/bin/harness.mjs status [runId] [--session S]
//   node .kantoku/bin/harness.mjs submit <runId> <phase> [--advance] [--json '<evidence>']
//   node .kantoku/bin/harness.mjs approve <runId> <gate> <approve|reject> [--feedback "..."]
//   node .kantoku/bin/harness.mjs revert  <runId> <phase> <target> [--reason "..."]
//   node .kantoku/bin/harness.mjs result  [runId]
//   node .kantoku/bin/harness.mjs cancel  [runId]
//   node .kantoku/bin/harness.mjs list
//   node .kantoku/bin/harness.mjs agentstop --session S      # simulate agentStop hook
//   node .kantoku/bin/harness.mjs edit --session S --path P  # simulate preToolUse hook
import * as C from "../src/conductor.mjs";
import { loadPipeline, getPhase } from "../src/pipeline.mjs";
import { loadRun, listRuns } from "../src/store.mjs";

const argv = process.argv.slice(2);
const cmd = argv[0];
const positional = [];
const flags = {};
for (let i = 1; i < argv.length; i++) {
  const a = argv[i];
  if (a.startsWith("--")) {
    const key = a.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith("--")) {
      flags[key] = true;
    } else {
      flags[key] = next;
      i++;
    }
  } else {
    positional.push(a);
  }
}

function out(obj) {
  console.log(JSON.stringify(obj, null, 2));
}

// Auto-attest every judgment item as met — for scripted dry-runs.
function autoJudgments(runId, phaseId) {
  const pipeline = loadPipeline();
  const state = loadRun(runId);
  const pid = phaseId || (state && state.currentPhase);
  const phase = getPhase(pipeline, pid);
  const items = (phase && phase.judgmentGate) || [];
  const judgments = {};
  items.forEach((_, i) => {
    judgments[String(i + 1)] = { met: true, note: "auto-attested (debug CLI)" };
  });
  return { judgments, artifactsWritten: phase && phase.produces ? [phase.produces] : [] };
}

switch (cmd) {
  case "start":
    out(C.start({ sessionId: flags.session, request: positional[0], profile: flags.profile }));
    break;
  case "status":
    out(C.status({ sessionId: flags.session, runId: positional[0] }));
    break;
  case "submit": {
    const [runId, phase] = positional;
    let evidence = {};
    if (flags.json) evidence = JSON.parse(flags.json);
    else if (flags.advance) evidence = autoJudgments(runId, phase);
    out(C.submit({ sessionId: flags.session, runId, phase, evidence }));
    break;
  }
  case "approve": {
    const [runId, gate, decision] = positional;
    out(C.approve({ sessionId: flags.session, runId, gate, decision, feedback: flags.feedback }));
    break;
  }
  case "revert": {
    const [runId, phase, target] = positional;
    out(
      C.submit({
        sessionId: flags.session,
        runId,
        phase,
        evidence: { route: "revert", revertTo: target, reason: flags.reason || "debug revert" },
      })
    );
    break;
  }
  case "result":
    out(C.result({ sessionId: flags.session, runId: positional[0] }));
    break;
  case "cancel":
    out(C.cancel({ sessionId: flags.session, runId: positional[0] }));
    break;
  case "list":
    out(listRuns().map((s) => ({ runId: s.runId, status: s.status, phase: s.currentPhase, request: s.request })));
    break;
  case "agentstop":
    out(C.decideAgentStop({ sessionId: flags.session }));
    break;
  case "edit":
    out(C.decideEdit({ sessionId: flags.session, filePath: flags.path }));
    break;
  default:
    console.error("Unknown command. See header of harness.mjs for usage.");
    process.exit(1);
}
