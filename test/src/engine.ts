// Typed façades over the untyped ESM engine.
//
// The engine is plain .mjs with no declarations (by design — zero build step, zero
// dependencies). Rather than scatter `any` through the tests, each module gets one
// narrow interface describing exactly the surface the tests exercise. If the engine's
// API drifts, these break at type-check time.
import { engineUrl } from "./helpers.js";

export interface RootInfo {
  root: string | null;
  source: "env" | "host-pin" | "cwd-walkup" | "unresolved";
  error?: string;
}

export interface PathsModule {
  PLUGIN_DIR: string;
  DEFAULT_PIPELINE_PATH: string;
  DEFAULT_PERSONAS_DIR: string;
  KantokuProjectRootError: new (tried: string[]) => Error & { tried: string[] };
  projectRootRejection(dir: string): string | null;
  isPlausibleProjectRoot(dir: string): boolean;
  setProjectRoot(dir: string | null | undefined): boolean;
  resetProjectRoot(): void;
  projectRoot(): string;
  projectRootInfo(): RootInfo;
  repoRoot(): string;
  projectKantokuDir(): string;
  projectPipelinePath(): string;
  projectPersonasDir(): string;
  projectScriptsDir(): string;
  runsDir(): string;
  bySessionDir(): string;
  runDir(runId: string): string;
  statePath(runId: string): string;
  artifactsDir(runId: string): string;
  personaPath(personaId: string): string;
  scriptPath(name: string): string | null;
  resolvePipelineSource(): { path: string; isProjectLocal: boolean };
  sessionPointerPath(sessionId: string): string;
}

export interface ConductorModule {
  start(args: { sessionId?: string; request?: string; profile?: string }): {
    ok: boolean;
    runId?: string;
    phase?: string;
    error?: string;
  };
  status(args: { sessionId?: string; runId?: string }): {
    ok: boolean;
    currentPhase?: string;
    projectRoot?: RootInfo;
    error?: string;
  };
  decideEdit(args: { sessionId?: string; filePath?: string }): { allow: boolean; reason?: string };
  decideAgentStop(args: { sessionId?: string }): { block: boolean; reason?: string };
  setProjectRoot(dir: string | null | undefined): boolean;
  projectRootInfo(): RootInfo;
}

export interface GateCommand {
  label: string;
  run: string[];
  cwd?: string;
}

export interface HardGate {
  commands?: GateCommand[];
  timeoutSec?: number;
}

export interface GateCheck {
  kind: string;
  label: string;
  passed: boolean;
  detail: string;
  logFile?: string | null;
}

export interface GatesModule {
  runHardGate(
    pipeline: unknown,
    state: { runId: string; order: string[]; phases: Record<string, { status: string }> },
    phase: { id: string; hardGate?: HardGate },
  ): { passed: boolean; checks: GateCheck[] };
}

export interface PipelineModule {
  clearPipelineCache(): void;
  loadPipeline(): {
    phases: Array<{ id: string; title?: string; editsSource?: boolean; hardGate?: HardGate }>;
  };
}

// All suites share ONE engine instance, exactly as a real host does. Isolation
// between tests comes from resetProjectRoot() + clearPipelineCache(), not from
// re-importing: a cache-busted `paths.mjs?g=N` would be a *different* singleton from
// the one conductor.mjs imports, which is precisely the split-brain the fix removes.
export const loadPaths = (): Promise<PathsModule> =>
  import(engineUrl("src", "paths.mjs")) as Promise<PathsModule>;
export const loadConductor = (): Promise<ConductorModule> =>
  import(engineUrl("src", "conductor.mjs")) as Promise<ConductorModule>;
export const loadGates = (): Promise<GatesModule> =>
  import(engineUrl("src", "gates.mjs")) as Promise<GatesModule>;
export const loadPipelineModule = (): Promise<PipelineModule> =>
  import(engineUrl("src", "pipeline.mjs")) as Promise<PipelineModule>;
