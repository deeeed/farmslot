import type {
  EvidenceStillFormat,
  RecipeActionManifestDocument,
  RecipeArtifactManifestEntry,
  RecipeClaimDeclaration,
  RecipeClaimLedger,
  RecipeEvidenceCaptureBinding,
  RecipeExecutionApproval,
  RecipeExecutionCapability,
  RecipeExecutionPlan,
  RecipeFailureCause,
  RecipeFlowUpdate,
  RecipeRecordingInterruption,
  RecipeRecordingTarget,
  RecipeResolutionDocument,
  RecipeSourceProvenance,
  UiObserverRef,
} from '@farmslot/protocol';

export type RecipeRunStatus = 'pass' | 'fail' | 'unknown';
export type RecipeVideoRecordingMode = 'off' | 'full-run';

/** A trusted host cannot display the recipe HUD on this runtime. */
export interface RecipeHudUnavailable {
  state: 'unavailable';
  reason: 'opaque-runtime';
}

export interface RecipeRunRequest {
  /** Host-reported HUD suppression retained in the summary and trace metadata. */
  hud?: RecipeHudUnavailable;
  /** Contained original packages retained by the engine for explicit comparisons. */
  comparisonDependencies?: readonly string[];
  /** Frozen review identity supplied by the trusted host, never recipe parameters. */
  comparisonSnapshot?: Pick<import('@farmslot/protocol').ReviewDiffSnapshot, 'baseSha' | 'headSha'>;
  /** Trusted host closeout, after recording stops and before package publication/validation. */
  finalizeArtifacts?(context: RecipeArtifactFinalization): Promise<void>;
  /** Cancels execution; authored teardown runs without the cancelled signal. */
  signal?: AbortSignal;
  /** Called once the run has exclusively claimed its artifact folder; a refused run never calls it. */
  onAdmitted?(artifactsDir: string): void;
  recipePath?: string;
  recipeDocument?: unknown;
  artifactsDir: string;
  projectRoot?: string;
  env?: Record<string, string | undefined>;
  /** Disable ambient process inheritance when the caller supplies the complete execution environment. */
  inheritProcessEnv?: boolean;
  recordVideo?: boolean | RecipeVideoRecordingMode | RecipeVideoRecordingOptions;
  /** Task-owned root registry. Standalone and QA runs use recipe proofTargets. */
  claims?: readonly RecipeClaimDeclaration[];
  /** Task acceptance ledger sync mode: auto (default), host (caller owns), or off. */
  taskAcceptance?: 'auto' | 'host' | 'off';
  /** Required whenever an operator explicitly disables UI recording. */
  recordingReason?: string;
  /** Provenance assigned by the caller; omitted sources receive unknown trust. */
  source?: RecipeSourceProvenance;
  /** Out-of-band approval bound to the fully resolved execution-plan digest. */
  approval?: RecipeExecutionApproval;
  /** Root recipe parameters. Defaults from paramsSchema are applied first. */
  params?: Record<string, unknown>;
  /** Active adapter used for recipe selection and manifest capability validation. */
  adapter?: string;
  /** Ordered recipe library sources; the first source declaring a recipe ref wins. */
  librarySources?: RecipeLibrarySource[];
  /** Package versions the host provides for checking each library's `requires`. */
  packageVersions?: Readonly<Record<string, string>>;
  /** How the caller chose a library recipe by name; recorded in the summary. */
  selection?: RecipeSelection;
  /** Actions the selected task action manifest provides; recorded in the summary. */
  taskActions?: RecipeTaskAction[];
  /**
   * Partial execution: stop the root graph after this node succeeds, then run the recipe's
   * declared teardown. The node must be reachable from workflow.entry.
   */
  stopAfterNode?: string;
  /** Gateway-authorised rejected-criterion repair, supplied by the hosted task wrapper. */
  repairScope?: RecipeRunRepairScope;
}

/** A checked repair scope and the local roots of its retained original packages. */
export interface RecipeRunRepairScope {
  scope: import('@farmslot/protocol').RecipeRepairScope;
  /** Absolute package root for each scope source, keyed by recipeRunId. */
  sourceRoots: Readonly<Record<string, string>>;
}

export interface RecipeLibrarySource {
  /** Source name used in resolution output. Defaults to the directory basename. */
  name?: string;
  /** Library root directory containing recipes/ and optionally runner-owned manifests/actions. */
  root: string;
  /** Trust comes from caller configuration, never from library contents. */
  provenance?: RecipeSourceProvenance;
  /** Where the entry was configured: --library flag, RECIPE_LIBRARY_PATH, the personal default, or task-local. */
  origin?: RecipeLibraryOrigin;
  /** Root of the RECIPE_LIBRARY_PATH entry with the same name that a --library flag replaced. */
  overrides?: string;
}

export type RecipeLibraryOrigin = 'flag' | 'env' | 'default' | 'task';

/** A library recipe chosen by name: ref, qualified platform alias, or `<library>.<ref>` id. */
export interface RecipeSelection {
  /** The name as given. */
  name: string;
  resolvedBy: 'ref' | 'alias' | 'id';
  /** Library that provided the recipe. */
  source: string;
  /** Recipe file relative to that library root. */
  file: string;
  path: string;
}

export interface LoadedRecipeLibrarySource {
  name: string;
  root: string;
  recipeCount: number;
  provenance: RecipeSourceProvenance;
}

export interface RecipeShadowEntry {
  ref: string;
  /** Winning source. */
  source: string;
  /** Catalog file path relative to the winning source's root. */
  file: string;
  /** Source names shadowed at lower precedence. */
  shadows: string[];
}

export interface RecipeLibrarySummary {
  sources: LoadedRecipeLibrarySource[];
  /** Every cross-source shadowing in the resolution, used or not. */
  shadowed: RecipeShadowEntry[];
}

export interface RecipeRunResult {
  status: RecipeRunStatus;
  summaryPath: string;
  tracePath: string;
  artifactManifestPath: string;
  recipePath: string;
  claimsPath: string;
  claims: RecipeClaimLedger;
  /** A repair's engine-selected rows; retained evidence paths resolve from the attempt root. */
  selectedClaims?: import('@farmslot/protocol').RecipeClaimEvidence[];
  /** The run video's recording stream stopped early; the partial video was kept. */
  captureInterruption?: RecipeRunCaptureInterruption;
}

/** The engine remains the only summary/manifest writer. Hosts register sidecars before sealing. */
export interface RecipeArtifactFinalization {
  readonly artifactsDir: string;
  readonly result: RecipeRunResult;
  readonly summary: Readonly<SummaryDocument> & Readonly<Record<string, unknown>>;
  readonly trace: readonly TraceEntry[];
  artifacts(): RecipeArtifactManifestEntry[];
  register(entry: RecipeArtifactManifestEntry): void;
  /** Add host metadata; engine-owned fields cannot be replaced. */
  annotateSummary(metadata: Readonly<Record<string, unknown>>): void;
  annotateManifest(metadata: Readonly<Record<string, unknown>>): void;
}

export interface RecipeRunCaptureInterruption extends RecipeRecordingInterruption {
  /** Package-relative path of the partial video. */
  videoPath: string;
  message: string;
}

export interface RecipeRunner {
  /** Resolve and authorize the exact execution plan without running actions or writing artifacts. */
  preflight(request: RecipeRunRequest): Promise<RecipeExecutionPlan>;
  run(request: RecipeRunRequest): Promise<RecipeRunResult>;
}

export interface RecipeLogger {
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

/**
 * An action the run's task action manifest declared. `official` marks a redeclared
 * official action; `shadows` names the runtime or library sources it replaced.
 */
export interface RecipeTaskAction {
  action: string;
  official: boolean;
  shadows?: string[];
  digest?: string;
}

export interface RecipeRunnerProvenance {
  source: string;
  git_ref: string;
  name?: string;
  version?: string;
}

export interface CreateRecipeRunnerOptions {
  actionManifest: RecipeActionManifestDocument;
  adapters: ActionHandler[];
  /** Caller-owned default provenance. Omit to fail closed with unknown trust. */
  defaultSource?: RecipeSourceProvenance;
  logger?: RecipeLogger;
  hud?: RecipeHudOptions | false;
  runner?: RecipeRunnerProvenance;
  recording?: RecipeRecordingOptions;
  /** Capabilities denied when recipe or implementation provenance is not trusted. */
  blockedCapabilities?: RecipeExecutionCapability[];
}

export interface RecipeVideoRecordingOptions {
  mode?: RecipeVideoRecordingMode;
  maxFps?: number;
  maxSize?: number;
  /** Format of the stills the engine writes; WebP unless set (ADR-062 Amendment 17). */
  stillFormat?: EvidenceStillFormat;
  reason?: string;
  maxDurationMs?: number;
  maxBytes?: number;
  target?: RecordingTarget;
}

export interface RecordingAdmissionContext {
  backend: string;
  target: RecordingTarget;
  projectRoot: string;
  artifactsDir: string;
}
export interface RecordingAdmissionLease {
  key: string;
  release(): Promise<void>;
}
export interface RecordingAdmission {
  acquire(context: RecordingAdmissionContext): Promise<RecordingAdmissionLease>;
}

export interface RecipeRecordingOptions {
  admission?: RecordingAdmission;
  targetProvider?: RecordingTargetProvider;
  videoRecorder?: VideoRecorder;
  /** Why the assigned target has no video recorder; set by a trusted provider or host. */
  unsupportedReason?: string;
}

export interface RecordingTargetProvider {
  resolveRecordingTarget(context: RecordingTargetContext): Promise<RecordingTarget>;
}

export interface RecordingTargetContext {
  nodeId: string;
  node: Record<string, unknown>;
  recipe: unknown;
  projectRoot: string;
  artifactsDir: string;
  env: Record<string, string | undefined>;
  scope?: 'run' | 'node';
}

export type RecordingTarget = RecipeRecordingTarget;

export interface VideoRecorderDoctorOptions {
  /** Cancels a doctor still waiting, e.g. for the host's capture slot. */
  signal?: AbortSignal;
}

export interface VideoRecorderStartRequest {
  outputPath: string;
  target: RecordingTarget;
  maxFps?: number;
  maxSize?: number;
  nodeId: string;
  record: 'full_run';
  /** Cancels a start still waiting, e.g. for the host's capture slot. */
  signal?: AbortSignal;
}

export interface ActiveVideoRecording {
  stop(): Promise<VideoRecordingResult>;
  /** Capture a PNG from this recording's stream, if the provider supports it. */
  snapshot?(outputPath: string): Promise<Record<string, unknown>>;
  /** Resolves once the current segment's frame zero is bounded and the segment has recorded
   * one EVIDENCE_PADDING_MS past it, waiting through a capture restart. The engine waits for
   * it before every proof node (ADR-062 Amendments 15 and 16). */
  ready?(): Promise<void>;
}

export interface VideoRecordingSegment {
  /** Original media relative to the recorder's staging directory. */
  path: string;
  gapBefore?: boolean;
  recorder?: RecipeArtifactManifestEntry['recorder'];
  timing?: import('@farmslot/protocol').RecipeVideoTiming;
  timingUnavailableReason?: string;
  /** Raw provider timing evidence, relative to the private video staging directory. */
  timingEvidencePath?: string;
  /** The recording stream stopped early; the output holds the frames captured until then. */
}

export interface VideoRecordingResult {
  segments: VideoRecordingSegment[];
  interruption?: RecipeRecordingInterruption;
}

export interface VideoRecorder {
  name: string;
  /** Progressive backend keeps continuous original segment clocks without restarting capture. */
  continuousSegments?: boolean;
  version?: string;
  platform?: string;
  doctor?(options?: VideoRecorderDoctorOptions): Promise<VideoRecorderDoctorResult>;
  start(request: VideoRecorderStartRequest): Promise<ActiveVideoRecording>;
}

export interface VideoRecorderDoctorResult {
  ok: boolean;
  code: string;
  message: string;
  suggestedFix?: string;
}

export interface RecipeHudOptions {
  enabled?: boolean;
  title?: string;
  display?: RecipeHudDisplayOptions;
}

export interface RecipeHudDisplayOptions {
  layout?: 'bottom-bar' | 'docked-bottom' | 'card';
  position?: 'bottom' | 'top' | 'bottom-right' | 'bottom-left' | 'top-right' | 'top-left';
  showTitle?: boolean;
  /** Show node/action/proof metadata. Hidden by default because HUD copy is for humans, not trace/debug labels. */
  showDebug?: boolean;
  /** Show authored detail as a second HUD line. Hidden by default because detail is trace/review metadata, not the current intent. */
  showDetail?: boolean;
  maxDetailLines?: number;
  width?: string;
}

export interface ActionResult {
  case?: string;
  output?: unknown;
  artifacts?: RecipeArtifactManifestEntry[];
  phases?: RecipeActionPhase[];
  observations?: RecipeObservations;
  observationWarnings?: RecipeObservationWarning[];
}

export interface RecipeActionPhase {
  phase: 'start' | 'move' | 'end';
  x: number;
  y: number;
  elapsedMs: number;
}

export interface ActionExecutionContext {
  signal?: AbortSignal;
  nodeId: string;
  recipe: unknown;
  projectRoot: string;
  artifactsDir: string;
  env: Record<string, string | undefined>;
  outputs: ReadonlyMap<string, unknown>;
  getOutput(nodeId: string): unknown;
  resolveProjectPath(relativePath: string): string;
  resolveArtifactPath(relativePath: string): string;
  getRunFileOffset(relativePath: string): number | undefined;
  registerArtifact(entry: RecipeArtifactManifestEntry): void;
  captureRecordingSnapshot?(relativePath: string): Promise<Record<string, unknown>>;
  logger: RecipeLogger;
}

export interface ActionHandler {
  action: string;
  testOnly?: boolean;
  capabilities?: RecipeExecutionCapability[];
  source?: RecipeSourceProvenance;
  resolveSourceDigest?: () => Promise<string>;
  execute(node: Record<string, unknown>, context: ActionExecutionContext): Promise<ActionResult>;
  observe?(
    refs: readonly UiObserverRef[],
    node: Record<string, unknown>,
    context: ActionExecutionContext,
  ): Promise<RecipeObservationResult>;
}

export type RecipeObservations = Partial<Record<UiObserverRef, unknown>>;

export interface RecipeObservationWarning {
  ref: UiObserverRef;
  message: string;
}

export interface RecipeObservationResult {
  observations?: RecipeObservations;
  warnings?: RecipeObservationWarning[];
}

export interface RecipeCallTrace {
  ref: string;
  digest: string;
  source: string;
  file: string;
  adapter?: string;
}

export interface ArtifactWriter {
  copyRecipe(recipe: unknown): Promise<string>;
  copyResolvedRecipe(digest: string, recipe: unknown): Promise<string>;
  writeRecipeResolution(resolution: RecipeResolutionDocument): Promise<string>;
  register(entry: RecipeArtifactManifestEntry): void;
  /** The registered entry at exactly this path, if any. */
  entry(relativePath: string): RecipeArtifactManifestEntry | undefined;
  list(): RecipeArtifactManifestEntry[];
  write(status: RecipeRunStatus, runner?: RecipeRunnerProvenance): Promise<string>;
}

export interface TraceEntry {
  /** Synthetic diagnostics carry timestamps but no executed invocation interval. */
  intervalSource?: 'execution' | 'diagnostic';
  nodeId: string;
  action: string;
  recipe?: RecipeCallTrace;
  intent?: string;
  proves?: string[];
  retryGroup?: string;
  retryAttempt?: number;
  /** Commands only: whether the resolved command line runs an automated test suite. */
  runsTests?: boolean;
  startedAt: string;
  endedAt: string;
  durationMs: number;
  ok: boolean;
  cause_class?: RecipeFailureCause;
  next?: string;
  status?: RecipeRunStatus;
  case?: string;
  output?: unknown;
  phases?: RecipeActionPhase[];
  observations?: RecipeObservations;
  observationWarnings?: RecipeObservationWarning[];
  artifacts?: RecipeArtifactManifestEntry[];
  error?: string;
  /** Stable failure code, for example SCROLL_TARGET_NOT_VISIBLE. */
  error_code?: string;
  /** Observation preserved from the failed node, such as ui.scroll_to geometry. */
  error_details?: unknown;
}

export interface TraceWriter {
  record(entry: TraceEntry): void;
  list(): TraceEntry[];
  write(): Promise<string>;
}

/** Checkout the engine observed for a run; absent when the target is not a Git checkout. */
export interface RecipeRunSource extends Pick<
  RecipeEvidenceCaptureBinding,
  'sourceCommit' | 'sourceDirty'
> {
  /** The observed project root, relative to the attempt directory, so checks find its HEAD. */
  sourceRoot?: string;
}

export interface SummaryDocument extends RecipeRunSource {
  flow?: RecipeFlowUpdate;
  hud?: RecipeHudUnavailable;
  recipeRunId?: string;
  /** Digest of the retained, redacted execution inputs when recorded. */
  invocationDigest?: string;
  status: RecipeRunStatus;
  total: number;
  passed: number;
  failed: number;
  cause_counts: Record<RecipeFailureCause, number>;
  startedAt: string;
  endedAt: string;
  durationMs: number;
  harness: {
    name: '@farmslot/recipe-runner';
    version: string;
    action_manifest_schema: string;
  };
  runner?: RecipeRunnerProvenance;
  /** Present when recipe library sources were configured for the run. */
  recipeLibraries?: RecipeLibrarySummary;
  /** Present when the caller selected a library recipe by name. */
  recipeSelection?: RecipeSelection;
  /** Present when a task action manifest was selected: the actions it provides. */
  taskActions?: RecipeTaskAction[];
  /** Present when the run was partial; the root graph stopped after this node. */
  stopAfterNode?: string;
}

export interface SummaryWriter {
  write(summary: SummaryDocument): Promise<string>;
}
