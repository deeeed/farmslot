import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import {
  DEFAULT_RECORDED_EVIDENCE_POLICY,
  digestRecipeDocument,
  EVIDENCE_PADDING_MS,
  getRecipeActionManifestActionNames,
  hasUnresolvedRecipeFailure,
  isRecipeVisualCaptureAction,
  RECIPE_ASSERTION_ACTIONS,
  RECIPE_REPAIR_SCOPE_FILE,
  RECIPE_REPAIR_SELECTION_FILE,
  type RecipeActionManifestDocument,
  type RecipeArtifactManifestEntry,
  type RecipeClaimLedger,
  type RecipeEvidenceCaptureBinding,
  type RecipeExecutionPlan,
  type RecipeFlowUpdate,
  type RecipeRecordingTimelineDocument,
  recipeRepairScopeDigest,
  type RecipeRepairSelection,
  type RecipeVideoTiming,
  type RecordedEvidencePackageInput,
  type RecordingSegmentRef,
  selectRepairClaimSources,
  validateRecipeRecordingTarget,
  validateRecipeRepairScope,
} from '@farmslot/protocol';

import { proofDocument } from '../evidence/assertions.js';
import { deriveRecipeClaims } from '../evidence/claims.js';
import {
  observeRecipeCaptureSource,
  refreshRetainedComparisons,
  retainRecipeComparisons,
} from '../evidence/comparisons.js';
import { occurrenceRecordingCoverage } from '../evidence/moments.js';
import { selectedRecipeClaims, validateRecordedEvidencePackage } from '../evidence/package.js';
import {
  assertVisualClaimsObserveUi,
  planRecipeEvidence,
  type RecipeEvidencePlan,
} from '../evidence/plan.js';
import { materializeEvidenceStill } from '../evidence/stills.js';
import {
  JsonArtifactWriter,
  JsonSummaryWriter,
  JsonTraceWriter,
  summarizeTraceCounts,
} from '../node/writers.js';
import {
  createCaptureHelperVideoRecorder,
  errorMessage,
  manifestTarget,
} from '../recording/capture-helper.js';
import {
  CAPTURE_INTERRUPTED,
  captureInterruptedTraceEntry,
  runCaptureInterruption,
} from '../recording/capture-helper-interruption.js';
import { writeRecordingTimeline } from '../recording/timeline.js';
import { RECIPE_RUNNER_VERSION } from '../version.js';

import { assertRecipeArtifactDestinationAvailable } from './artifact-destination.js';
import {
  type ResolvedRecipeDependencies,
  resolveRecipeDependencies,
  rootResolutionRef,
  validateRecipeDependencyParams,
} from './compose.js';
import { executeRecipe } from './execution.js';
import {
  recipeAbortError,
  RecipeExecutionError,
  recipeFailureCause,
  recipeFailureTraceFields,
  RUNTIME_CONNECTION_CLOSED,
} from './failure.js';
import { buildRecipeInvocationTree, createRecipeFlowProjection } from './flow.js';
import { extractWorkflowGraph, type WorkflowGraph } from './graph.js';
import { buildHudNode, mergeHudDisplay } from './hud.js';
import { createRecipeInvocation } from './invocation.js';
import { isRecord, normalizeRelativePath, readJsonFile } from './json.js';
import {
  loadRecipeLibraries,
  logRecipeLibraryShadows,
  logRecipeLibrarySources,
  type RecipeLibraryResolution,
  type ResolvedLibraryRecipe,
} from './library.js';
import { resolveRecipeParams } from './parameters.js';
import { defaultObserverRefsFromManifest } from './passive-observations.js';
import {
  copyFileWithinRoots,
  digestFileWithinRoot,
  statFileWithinRoot,
  writeFileWithinRoot,
} from './path.js';
import {
  cleanupAbortedRunVideoRecording,
  removePartialRunVideoOutput,
} from './recording-cleanup.js';
import { boundRecording } from './recording-limits.js';
import { startSegmentedRecording } from './recording-segments.js';
import { RecipeResolutionError } from './resolution-error.js';
import {
  buildRecipeExecutionPlan,
  enforceRecipeExecutionPlan,
  recipeSourceForRequest,
  verifyExecutableSource,
} from './trust.js';
import { RECIPE_TRUST_ENV } from './trust-input.js';
import type {
  ActionHandler,
  ActiveVideoRecording,
  CreateRecipeRunnerOptions,
  RecipeHudOptions,
  RecipeLibrarySummary,
  RecipeLogger,
  RecipeRecordingOptions,
  RecipeRunCaptureInterruption,
  RecipeRunner,
  RecipeRunRequest,
  RecipeRunResult,
  RecipeRunSource,
  RecipeRunStatus,
  RecipeVideoRecordingOptions,
  RecordingAdmissionLease,
  SummaryDocument,
  TraceEntry,
  TraceWriter,
  VideoRecorder,
} from './types.js';
import { assertManifestIsValid, assertRecipeMatchesManifest } from './validation.js';

const RUNNER_BUILT_IN_ACTIONS = new Set(['call', 'end']);
const noopLogger: RecipeLogger = {
  info() {},
  warn() {},
  error() {},
};

interface ResolvedRecipeRun {
  projectRoot: string;
  artifactsDir: string;
  sourceRecipePath?: string;
  recipe: Record<string, unknown>;
  rootRef: string;
  params: Record<string, unknown>;
  recipeSource: ReturnType<typeof recipeSourceForRequest>;
  env: Record<string, string | undefined>;
  libraryResolution?: RecipeLibraryResolution;
  graph: WorkflowGraph;
  recipes: ReadonlyMap<string, ResolvedLibraryRecipe>;
  dependencyResolution: ResolvedRecipeDependencies;
  executionPlan: RecipeExecutionPlan;
  runLogPaths: ReadonlySet<string>;
  evidencePlan: RecipeEvidencePlan;
  proofNodeIds: ReadonlySet<string>;
  recordingRequired: boolean;
  videoOptions: RecipeVideoRecordingOptions & { mode: 'off' | 'full-run' };
}

export function defineActionHandler(adapter: ActionHandler): ActionHandler {
  if (!adapter.action.trim()) throw new Error('Action adapter action must be a non-empty string.');
  return adapter;
}

export function createRecipeRunner(options: CreateRecipeRunnerOptions): RecipeRunner {
  assertManifestIsValid(options.actionManifest);
  const declaredActions = new Set(getRecipeActionManifestActionNames(options.actionManifest));
  const adapterMap = new Map<string, ActionHandler>();

  for (const adapter of options.adapters) {
    if (!adapter.action.trim())
      throw new Error('Action adapter action must be a non-empty string.');
    if (!declaredActions.has(adapter.action) && adapter.testOnly !== true) {
      throw new Error(`Adapter ${adapter.action} is not declared by the recipe action manifest.`);
    }
    if (adapterMap.has(adapter.action)) {
      throw new Error(`Adapter ${adapter.action} is registered more than once.`);
    }
    adapterMap.set(adapter.action, adapter);
  }

  for (const action of declaredActions) {
    if (!adapterMap.has(action) && !RUNNER_BUILT_IN_ACTIONS.has(action)) {
      throw new Error(`Manifest action ${action} has no registered adapter.`);
    }
  }

  return new DefaultRecipeRunner(
    options.actionManifest,
    adapterMap,
    options.logger ?? noopLogger,
    options.hud,
    options.runner,
    options.recording,
    options.defaultSource,
    options.blockedCapabilities,
  );
}

async function collectRunFileOffsets(
  paths: ReadonlySet<string>,
  projectRoot: string,
): Promise<Map<string, number>> {
  const offsets = new Map<string, number>();
  for (const relativePath of paths) {
    try {
      const info = await statFileWithinRoot(projectRoot, relativePath);
      offsets.set(relativePath, info.size);
    } catch (error) {
      if (!isNodeFileMissingError(error)) throw error;
      offsets.set(relativePath, 0);
    }
  }
  return offsets;
}

function isNodeFileMissingError(error: unknown): boolean {
  return isRecord(error) && error.code === 'ENOENT';
}

/** Spawning Git fails with ENOENT when it is not installed; the source stays unknown, as for non-Git targets. */
async function observeRunSource(
  projectRoot: string,
  artifactsDir: string,
): Promise<RecipeRunSource> {
  try {
    const source = await observeRecipeCaptureSource(projectRoot);
    if (!source.sourceCommit) return source;
    const sourceRoot = path.relative(await realpath(artifactsDir), await realpath(projectRoot));
    return { ...source, sourceRoot: sourceRoot || '.' };
  } catch (error) {
    if (isRecord(error) && error.code === 'ENOENT' && error.path === 'git') return {};
    throw error;
  }
}

class DefaultRecipeRunner implements RecipeRunner {
  readonly #actionManifest: RecipeActionManifestDocument;
  readonly #adapters: ReadonlyMap<string, ActionHandler>;
  readonly #logger: RecipeLogger;
  readonly #defaultObserverRefs;
  readonly #hud: RecipeHudOptions | false | undefined;
  readonly #runnerProvenance: CreateRecipeRunnerOptions['runner'];
  readonly #recording: RecipeRecordingOptions | undefined;
  readonly #defaultSource: CreateRecipeRunnerOptions['defaultSource'];
  readonly #blockedCapabilities: CreateRecipeRunnerOptions['blockedCapabilities'];

  constructor(
    actionManifest: RecipeActionManifestDocument,
    adapters: ReadonlyMap<string, ActionHandler>,
    logger: RecipeLogger,
    hud: RecipeHudOptions | false | undefined,
    runnerProvenance: CreateRecipeRunnerOptions['runner'],
    recording: RecipeRecordingOptions | undefined,
    defaultSource: CreateRecipeRunnerOptions['defaultSource'],
    blockedCapabilities: CreateRecipeRunnerOptions['blockedCapabilities'],
  ) {
    this.#actionManifest = actionManifest;
    this.#adapters = adapters;
    this.#logger = logger;
    this.#defaultObserverRefs = defaultObserverRefsFromManifest(actionManifest);
    this.#hud = hud;
    this.#runnerProvenance = runnerProvenance;
    this.#recording = recording;
    this.#defaultSource = defaultSource;
    this.#blockedCapabilities = blockedCapabilities;
  }

  async preflight(request: RecipeRunRequest): Promise<RecipeExecutionPlan> {
    const { executionPlan, artifactsDir } = await this.#resolveRequest(request);
    enforceRecipeExecutionPlan(executionPlan, request, this.#blockedCapabilities);
    await assertRecipeArtifactDestinationAvailable(artifactsDir);
    return executionPlan;
  }

  async #resolveRequest(request: RecipeRunRequest): Promise<ResolvedRecipeRun> {
    if (!request.recipePath && request.recipeDocument == null) {
      throw new Error('Recipe run requires recipePath or recipeDocument.');
    }
    const projectRoot = path.resolve(request.projectRoot ?? process.cwd());
    const artifactsDir = path.resolve(request.artifactsDir);
    const env = {
      ...(request.inheritProcessEnv === false ? {} : process.env),
      ...(request.env ?? {}),
    };
    const trustEnv = new Set<string>(Object.values(RECIPE_TRUST_ENV));
    for (const [key, value] of Object.entries(env)) {
      if (value === undefined || trustEnv.has(key)) delete env[key];
    }
    // The engine owns the attempt directory; command nodes write proof files beside the package.
    env.RECIPE_ARTIFACTS_DIR = artifactsDir;
    const sourceRecipePath = request.recipePath ? path.resolve(request.recipePath) : undefined;
    const recipe = request.recipeDocument ?? (await readJsonFile(sourceRecipePath!));
    if (!isRecord(recipe)) throw new Error('Recipe document must be an object.');
    const recipeSource = recipeSourceForRequest(
      request,
      recipe,
      sourceRecipePath,
      this.#defaultSource,
    );
    const libraryResolution: RecipeLibraryResolution | undefined =
      request.librarySources && request.librarySources.length > 0
        ? await loadRecipeLibraries(request.librarySources, {
            adapter: request.adapter,
            ...(request.packageVersions ? { packageVersions: request.packageVersions } : {}),
          })
        : undefined;
    if (libraryResolution) logRecipeLibrarySources(this.#logger, libraryResolution);
    const recipes = libraryResolution?.recipes ?? new Map<string, ResolvedLibraryRecipe>();
    const externalRecipeIds = new Set(recipes.keys());
    assertRecipeMatchesManifest(recipe, this.#actionManifest, {
      externalRecipeIds,
      adapter: request.adapter,
    });
    const graph = extractWorkflowGraph(recipe);
    if (request.stopAfterNode !== undefined) {
      const stoppable = [...graph.mainNodeIds].filter(
        (nodeId) => graph.nodes[nodeId]?.action !== 'end',
      );
      if (!stoppable.includes(request.stopAfterNode)) {
        throw new RecipeResolutionError(
          'RECIPE_STOP_AFTER_NODE_INVALID',
          `stop-after-node ${request.stopAfterNode} is not a non-terminal node reachable from workflow.entry.`,
          `choose one of: ${stoppable.join(', ')}`,
        );
      }
    }
    if (request.repairScope) assertRecipeRepairRequest(request);
    const rootRef = rootRecipeRef(sourceRecipePath, recipes, recipeSource.digest!);
    const dependencyResolution = resolveRecipeDependencies({
      rootRef,
      root: recipe,
      rootSource: recipeSource,
      recipes,
    });
    if (libraryResolution) {
      // Warn only about shadowed refs this run executes, not every winner in the libraries.
      logRecipeLibraryShadows(
        this.#logger,
        libraryResolution,
        new Set([rootRef, ...dependencyResolution.recipes.keys()]),
      );
    }
    if (request.selection) {
      const { name, resolvedBy, source, file } = request.selection;
      this.#logger.info(`Recipe ${name} selected by ${resolvedBy}: ${source} · ${file}`);
    }
    for (const resolved of dependencyResolution.recipes.values()) {
      assertRecipeMatchesManifest(resolved.document, this.#actionManifest, {
        externalRecipeIds,
        adapter: request.adapter,
      });
    }
    const params = resolveRecipeParams(rootRef, recipe, request.params ?? {});
    const runLogPaths = validateRecipeDependencyParams({
      root: recipe,
      params,
      recipes: dependencyResolution.recipes,
      actionManifest: this.#actionManifest,
    });
    const evidencePlan = planRecipeEvidence(
      proofDocument(recipe),
      new Map(
        [...dependencyResolution.recipes].map(([ref, entry]) => [
          ref,
          proofDocument(entry.document),
        ]),
      ),
      request.claims,
    );
    dependencyResolution.document.flow = buildRecipeInvocationTree({
      rootRef,
      root: recipe,
      recipes: dependencyResolution.recipes,
      claimProjections: evidencePlan.nodes,
    });
    // Only here, before a run: re-deriving an existing recording must not refuse it.
    assertVisualClaimsObserveUi(evidencePlan);
    // Full-run capture binds before the first node that can prove something: a UI action or
    // an assertion, including one inside a called recipe. Setup before it stays unrecorded.
    const proofNodeIds = new Set(
      [...evidencePlan.nodes]
        .filter(
          ([, node]) => node.action.startsWith('ui.') || RECIPE_ASSERTION_ACTIONS.has(node.action),
        )
        .map(([nodeId]) => nodeId),
    );
    const needsUi = [...evidencePlan.nodes.values()].some((node) => node.action.startsWith('ui.'));
    const videoOptions = normalizeVideoRecordingOptions(
      request.recordVideo,
      needsUi,
      request.recordingReason,
    );
    const executionPlan = buildRecipeExecutionPlan({
      recipe,
      params,
      source: recipeSource,
      recipes: dependencyResolution.recipes,
      adapters: this.#adapters,
      actionManifest: this.#actionManifest,
      defaultObserverRefs: this.#defaultObserverRefs,
      projectRoot,
      artifactsDir,
      env,
      hud: this.#hud,
      recordVideo: videoOptions.mode === 'off' ? false : videoOptions,
    });
    return {
      projectRoot,
      artifactsDir,
      sourceRecipePath,
      recipe,
      rootRef,
      params,
      recipeSource,
      env,
      libraryResolution,
      graph,
      recipes: dependencyResolution.recipes,
      dependencyResolution,
      executionPlan,
      runLogPaths,
      evidencePlan,
      proofNodeIds,
      recordingRequired: needsUi,
      videoOptions,
    };
  }

  async run(request: RecipeRunRequest): Promise<RecipeRunResult> {
    const {
      projectRoot,
      artifactsDir,
      recipe,
      rootRef,
      params,
      env,
      libraryResolution,
      recipes,
      dependencyResolution,
      executionPlan,
      runLogPaths,
      evidencePlan,
      proofNodeIds,
      recordingRequired,
      videoOptions,
    } = await this.#resolveRequest(request);
    enforceRecipeExecutionPlan(executionPlan, request, this.#blockedCapabilities);
    const startedAt = new Date();
    const recipeRunId = randomUUID();
    const flow = createRecipeFlowProjection(
      dependencyResolution.document.flow!,
      recipeRunId,
      request.stopAfterNode !== undefined,
    );
    const runHud: RecipeHudOptions | false =
      this.#hud === false ? false : { ...this.#hud, display: { ...this.#hud?.display } };
    await mkdir(artifactsDir, { recursive: true });
    const runFileOffsets = await collectRunFileOffsets(runLogPaths, projectRoot);

    const artifactWriter = new JsonArtifactWriter(artifactsDir);
    const fileTraceWriter = new JsonTraceWriter(artifactsDir, this.#runnerProvenance, request.hud);
    const traceWriter: TraceWriter = {
      record(entry) {
        fileTraceWriter.record(entry);
        flow.record(entry);
      },
      list: () => fileTraceWriter.list(),
      write: () => fileTraceWriter.write(),
    };
    const summaryWriter = new JsonSummaryWriter(artifactsDir);
    let outputs: ReadonlyMap<string, unknown> = new Map();
    const recipePath = await artifactWriter.copyRecipe(recipe);
    request.onAdmitted?.(artifactsDir);
    const runSource = await observeRunSource(projectRoot, artifactsDir);
    const invocation = createRecipeInvocation(
      recipe,
      params,
      startedAt.toISOString(),
      request.claims,
      recipeRunId,
      runSource,
    );
    const totalByteBudget = videoOptions.maxBytes ?? DEFAULT_RECORDED_EVIDENCE_POLICY.maxBytes;
    const repairScope = request.repairScope?.scope;
    // Repair sources reuse the engine's checked closure retention; their bytes never change.
    const comparisons = await retainRecipeComparisons(
      [
        ...(request.comparisonDependencies ?? []),
        ...(repairScope?.sources ?? []).map(
          (source) => request.repairScope!.sourceRoots[source.recipeRunId]!,
        ),
      ],
      artifactsDir,
      recipeRunId,
      totalByteBudget,
    );
    for (const source of repairScope?.sources ?? []) {
      if (
        !comparisons.references.some(
          (reference) =>
            reference.recipeRunId === source.recipeRunId &&
            reference.closureIdentity === source.closureIdentity,
        )
      )
        throw new Error(
          `Repair source ${source.recipeRunId} no longer matches its frozen closure.`,
        );
    }
    if (comparisons.retainedBytes)
      videoOptions.maxBytes = totalByteBudget - comparisons.retainedBytes;
    if (comparisons.references.length) invocation.comparisonDependencies = comparisons.references;
    if (repairScope)
      invocation.repair = {
        repairId: repairScope.repairId,
        scopeDigest: recipeRepairScopeDigest(repairScope),
      };
    await artifactWriter.writeInvocation(invocation);
    const captures = new Map<string, RecipeEvidenceCaptureBinding>();
    const registerCapture = (entry: RecipeArtifactManifestEntry, nodeId?: string) => {
      // Capture authority belongs to the engine, even when a provider supplies metadata.
      const { capture: _providerBinding, ...artifact } = entry;
      artifactWriter.register({
        ...artifact,
        ...((artifact.type === 'screenshot' || artifact.type === 'video') && nodeId
          ? { capture: captures.get(nodeId), nodeId }
          : {}),
      });
    };
    for (const dependency of dependencyResolution.recipes.values()) {
      await artifactWriter.copyResolvedRecipe(dependency.provenance.digest!, dependency.document);
    }
    await artifactWriter.writeRecipeResolution(dependencyResolution.document);
    let pendingFlowAvailable = true;
    const publishPendingFlow = async (update: RecipeFlowUpdate) => {
      if (!pendingFlowAvailable) return;
      try {
        await artifactWriter.writePendingFlow(update);
      } catch (error) {
        // The viewer can proceed without pending flow after the prior snapshot is cleared.
        pendingFlowAvailable = false;
        this.#logger.warn(`Pending flow artifact could not be written: ${errorMessage(error)}`);
        await artifactWriter.removePendingFlow();
      }
    };
    let status: RecipeRunStatus = 'unknown';
    const segments: RecordingSegmentRef[] = [];
    const timelines = new Map<string, RecipeRecordingTimelineDocument>();
    const videoRecorder = videoOptions.mode !== 'off' ? this.#videoRecorder() : undefined;
    const startRunRecording = (recorder: VideoRecorder, signal: AbortSignal | undefined) =>
      this.#startRunVideoRecording({
        recorder,
        videoOptions,
        recipe,
        projectRoot,
        artifactsDir,
        env,
        signal,
      });
    let runRecording: RunVideoRecording | undefined;
    let captureInterruption: RecipeRunCaptureInterruption | undefined;
    let completionHudFailure: TraceEntry | undefined;
    const videoTimelines: { entry: RecipeArtifactManifestEntry; timing: RecipeVideoTiming }[] = [];
    let canExecute = true;
    if (videoRecorder) {
      try {
        const doctor = await videoRecorder.doctor?.({ signal: request.signal });
        if (doctor && !doctor.ok) {
          throw new RecipeExecutionError(
            'environment',
            `${videoRecorder.name} doctor ${doctor.code}: ${doctor.message}${doctor.suggestedFix ? ` Suggested fix: ${doctor.suggestedFix}` : ''}`,
          );
        }
        // Session setup can launch or replace a browser. Bind only after setup, before the
        // first proof node; explicit non-UI recording keeps its run-start boundary.
        if (!recordingRequired)
          runRecording = await startRunRecording(videoRecorder, request.signal);
      } catch (caught) {
        // A cancel while doctor or start waits for the host's capture slot is the run's cancel.
        const error = request.signal?.aborted ? recipeAbortError(request.signal) : caught;
        const message = errorMessage(error);
        const causeClass = recipeFailureCause(error, 'harness');
        traceWriter.record({
          nodeId: 'recipe-run:video',
          action: 'record.video',
          startedAt: startedAt.toISOString(),
          endedAt: new Date().toISOString(),
          durationMs: Date.now() - startedAt.getTime(),
          ok: false,
          cause_class: causeClass,
          error: message,
          ...recipeFailureTraceFields(error),
        });
        this.#logger.error(`record.video start failed: ${message}`);
        status = 'fail';
        canExecute = false;
      }
    }

    try {
      if (canExecute) {
        const execution = await executeRecipe({
          signal: request.signal,
          ref: rootRef,
          adapter: request.adapter,
          recipe,
          params,
          recipes,
          actionManifest: this.#actionManifest,
          adapters: this.#adapters,
          traceWriter,
          flow,
          claimProjections: evidencePlan.nodes,
          logger: this.#logger,
          defaultObserverRefs: this.#defaultObserverRefs,
          stillFormat: videoOptions.stillFormat ?? DEFAULT_RECORDED_EVIDENCE_POLICY.stillFormat,
          prepareNode: async (nodeId, node, signal) => {
            const captureAnnotations = isRecipeVisualCaptureAction(node.action);
            if (
              captureAnnotations &&
              node.ac !== undefined &&
              !evidencePlan.declarations.some((claim) => claim.id === node.ac)
            )
              throw new RecipeExecutionError(
                'harness',
                `Unknown capture claim ${String(node.ac)}.`,
              );
            if (
              captureAnnotations &&
              node.role !== undefined &&
              node.role !== 'before' &&
              node.role !== 'after' &&
              node.role !== 'review'
            )
              throw new RecipeExecutionError('harness', 'Invalid capture role.');
            captures.set(nodeId, {
              recipeRunId,
              nodeId,
              traceIndex: traceWriter.list().length,
              ...(captureAnnotations && typeof node.ac === 'string' ? { ac: node.ac } : {}),
              ...(captureAnnotations &&
              (node.role === 'before' || node.role === 'after' || node.role === 'review')
                ? { role: node.role }
                : {}),
              ...((captureAnnotations && (node.ac !== undefined || node.role !== undefined)) ||
              proofNodeIds.has(nodeId)
                ? await observeRecipeCaptureSource(projectRoot)
                : {}),
            });
            if (videoRecorder && !runRecording && proofNodeIds.has(nodeId)) {
              try {
                runRecording = await startRunRecording(videoRecorder, signal);
              } catch (error) {
                throw new RecipeExecutionError(
                  'environment',
                  `record.video start failed: ${errorMessage(error)}`,
                  { cause: error },
                );
              }
              // A recorder's first frame trails its start, so the first proof node waits one
              // evidence padding: it lands inside the capture with footage before it.
              await delay(EVIDENCE_PADDING_MS, undefined, { signal });
            }
            // No proof node starts while a recorder restarts capture and its zero is unbounded.
            const recording = runRecording?.recording;
            if (recording?.ready && proofNodeIds.has(nodeId))
              await untilAborted(recording.ready(), signal);
          },
          createContext: (nodeId, activeRecipe, activeOutputs, getOutput) =>
            this.#createExecutionContext({
              nodeId,
              recipe: activeRecipe,
              projectRoot,
              artifactsDir,
              env,
              outputs: activeOutputs,
              getOutput,
              registerArtifact: (entry) => registerCapture(entry, nodeId),
              runFileOffsets,
              recording: runRecording,
            }),
          bindArtifactOccurrence: (nodeId, traceIndex) => {
            const capture = captures.get(nodeId);
            if (capture) capture.traceIndex = traceIndex;
          },
          registerArtifacts: async (artifacts, nodeId) => {
            const capture = nodeId ? captures.get(nodeId) : undefined;
            if (capture) capture.traceIndex = traceWriter.list().length;
            if (capture?.sourceCommit) {
              let source;
              try {
                source = await observeRecipeCaptureSource(projectRoot);
              } catch (error) {
                capture.sourceDirty = true;
                throw error;
              }
              if (
                source.sourceCommit !== capture.sourceCommit ||
                source.sourceDirty !== capture.sourceDirty
              )
                capture.sourceDirty = true;
            }
            for (const artifact of artifacts) registerCapture(artifact, nodeId);
          },
          publishPendingFlow,
          publishHudProgress: this.#hudAction()
            ? (hudStatus, event) => {
                if (
                  runHud &&
                  isRecord(event.node.display) &&
                  event.node.display.position !== undefined
                ) {
                  runHud.display = mergeHudDisplay(runHud, {
                    display: { position: event.node.display.position },
                  });
                }
                return this.#publishHudProgressOrRecord(traceWriter, hudStatus, event, runHud);
              }
            : undefined,
          ...(request.stopAfterNode !== undefined ? { stopAfterNode: request.stopAfterNode } : {}),
        });
        status = hasUnresolvedRecipeFailure(traceWriter.list()) ? 'fail' : execution.status;
        outputs = execution.outputs;
      }

      artifactWriter.register({
        path: 'summary.json',
        type: 'summary',
        label: 'Run summary',
        category: 'system',
      });
      artifactWriter.register({
        path: 'trace.json',
        type: 'trace',
        label: 'Execution trace',
        category: 'system',
      });
      if (status === 'pass' || status === 'fail') {
        const runHudStartedAt = new Date();
        try {
          await this.#publishRunHud(
            status,
            {
              recipe,
              projectRoot,
              artifactsDir,
              env,
              outputs,
              flow: flow.finish(status, request.stopAfterNode !== undefined),
            },
            runHud,
          );
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          const fields = recipeFailureTraceFields(error);
          const captureEndpointLost =
            captureInterruption && fields.error_code === RUNTIME_CONNECTION_CLOSED;
          completionHudFailure = {
            nodeId: 'recipe-complete:hud',
            action: 'app.hud',
            startedAt: runHudStartedAt.toISOString(),
            endedAt: new Date().toISOString(),
            durationMs: Date.now() - runHudStartedAt.getTime(),
            ok: false,
            cause_class: captureEndpointLost ? 'environment' : recipeFailureCause(error, 'harness'),
            error: message,
            ...fields,
            ...(captureEndpointLost
              ? {
                  error_code: CAPTURE_INTERRUPTED,
                  error_details: { runtime_error_code: fields.error_code },
                }
              : {}),
          };
          traceWriter.record(completionHudFailure);
          this.#logger.error(`app.hud complete update failed: ${message}`);
          status = 'fail';
        }
      }
      if (runRecording) {
        const recordingToStop = runRecording;
        runRecording = undefined;
        try {
          // Keep final assertion ranges inside the video despite the observed 388 ms clock bound.
          if (!request.signal?.aborted) await delay(400);
          const { videos, interruption, releaseFailure } = await this.#stopRunVideoRecording(
            recordingToStop,
            traceWriter,
            artifactWriter,
            startedAt,
          );
          for (const video of videos)
            if (video.timing) videoTimelines.push({ entry: video.entry, timing: video.timing });
          if (releaseFailure) {
            this.#logger.error(`Recording lease cleanup failed: ${releaseFailure}`);
            status = 'fail';
          }
          if (interruption) {
            // The partial video stays registered as evidence; the run still fails, typed.
            captureInterruption = interruption;
            if (completionHudFailure?.error_code === RUNTIME_CONNECTION_CLOSED) {
              completionHudFailure.error_code = CAPTURE_INTERRUPTED;
              completionHudFailure.cause_class = 'environment';
              completionHudFailure.error_details = {
                runtime_error_code: RUNTIME_CONNECTION_CLOSED,
              };
            }
            this.#logger.error(`record.video interrupted: ${interruption.message}`);
            status = 'fail';
          }
        } catch (error) {
          const message = errorMessage(error);
          await removePartialRunVideoOutput(recordingToStop.outputPath, this.#logger);
          await rm(recordingToStop.stagingRoot, { recursive: true, force: true });
          traceWriter.record({
            nodeId: 'recipe-run:video',
            action: 'record.video',
            startedAt: startedAt.toISOString(),
            endedAt: new Date().toISOString(),
            durationMs: Date.now() - startedAt.getTime(),
            ok: false,
            cause_class: recipeFailureCause(error, 'harness'),
            error: message,
          });
          this.#logger.error(`record.video failed: ${message}`);
          status = 'fail';
        }
      }
      for (const entry of artifactWriter
        .list()
        .filter((artifact) => artifact.type === 'video' && artifact.sha256)) {
        for (const still of artifactWriter.list()) {
          const source = still.metadata?.recordedEvidence;
          if (isRecord(source) && source.videoPath === entry.path)
            source.videoDigest = `sha256:${entry.sha256}`;
        }
      }
      for (const { entry, timing } of videoTimelines) {
        try {
          entry.timelinePath = await writeRecordingTimeline(
            artifactsDir,
            entry.path,
            timing,
            traceWriter.list(),
          );
          artifactWriter.register(entry);
          artifactWriter.register({
            path: entry.timelinePath,
            type: 'json',
            category: 'system',
            label: 'Recording frames and action markers',
          });
        } catch (error) {
          // Valid footage is retained when its optional trace alignment is unavailable.
          entry.timelineUnavailableReason = errorMessage(error);
          artifactWriter.register(entry);
        }
      }
    } finally {
      if (runRecording) {
        const recordingToCleanup = runRecording;
        runRecording = undefined;
        await cleanupAbortedRunVideoRecording(recordingToCleanup, this.#logger);
      }
    }
    const endedAt = new Date();
    flow.setRunInterval({ startedAt: startedAt.toISOString(), endedAt: endedAt.toISOString() });
    const tracePath = await traceWriter.write();
    const trace = traceWriter.list();
    for (const artifact of artifactWriter.list()) {
      if (artifact.type !== 'video') continue;
      const videoDigest = artifact.sha256
        ? `sha256:${artifact.sha256}`
        : await digestFileWithinRoot(artifactsDir, artifact.path);
      segments.push({
        videoPath: artifact.path,
        videoDigest,
        ...(artifact.timelinePath ? { timelinePath: artifact.timelinePath } : {}),
        ...(artifact.metadata?.gapBefore === true ? { gapBefore: true } : {}),
      });
      if (artifact.timelinePath)
        timelines.set(
          artifact.path,
          (await readJsonFile(
            path.join(artifactsDir, artifact.timelinePath),
          )) as RecipeRecordingTimelineDocument,
        );
    }
    const pendingClaims = deriveRecipeClaims({
      recipeRunId,
      ...evidencePlan,
      trace,
      artifacts: artifactWriter.list(),
      segments,
      timelines,
    });
    const derivativeIssues: { nodeId?: string; error: string }[] = [];
    const requiredStills = [...new Set(pendingClaims.flatMap((claim) => claim.assertionIndices))];
    await mkdir(path.join(artifactsDir, 'stills'), { recursive: true });
    for (const traceIndex of requiredStills) {
      const nodeId = trace[traceIndex]?.nodeId;
      if (
        !trace[traceIndex]?.action.startsWith('ui.') ||
        artifactWriter
          .list()
          .some(
            (artifact) =>
              artifact.type === 'screenshot' &&
              artifact.nodeId === nodeId &&
              isRecord(artifact.metadata?.recordedEvidence),
          )
      )
        continue;
      const segment = occurrenceRecordingCoverage(traceIndex, segments, timelines).segments.at(-1);
      const timeline = segment ? timelines.get(segment.videoPath) : undefined;
      if (!segment || !timeline) continue;
      try {
        const still = await materializeEvidenceStill(
          artifactsDir,
          segment,
          timeline,
          traceIndex,
          trace,
          videoOptions.stillFormat ?? DEFAULT_RECORDED_EVIDENCE_POLICY.stillFormat,
        );
        if (still) artifactWriter.register(still);
      } catch (error) {
        // The source clip remains usable; retain the failed derivative as package diagnostics.
        artifactWriter.register({
          path: 'recording-derivatives.json',
          type: 'json',
          category: 'diagnostic',
          label: 'Evidence derivative limitations',
        });
        derivativeIssues.push({ nodeId, error: errorMessage(error) });
      }
    }
    if (derivativeIssues.length)
      await writeFileWithinRoot(
        artifactsDir,
        'recording-derivatives.json',
        JSON.stringify(derivativeIssues),
      );
    const claims: RecipeClaimLedger = {
      schemaVersion: 2,
      recipeRunId,
      criteria: deriveRecipeClaims({
        recipeRunId,
        ...evidencePlan,
        trace,
        artifacts: artifactWriter.list(),
        segments,
        timelines,
      }),
      recording: {
        status:
          videoOptions.mode === 'off'
            ? recordingRequired
              ? 'explicit-off'
              : 'not-required'
            : captureInterruption
              ? 'incomplete'
              : segments.length
                ? 'complete'
                : 'failed',
        ...(videoOptions.reason ? { reason: videoOptions.reason } : {}),
        segments,
      },
    };
    const claimsPath = await writeFileWithinRoot(
      artifactsDir,
      'acceptance-status.json',
      `${JSON.stringify(claims, null, 2)}\n`,
    );
    artifactWriter.register({
      path: 'acceptance-status.json',
      type: 'json',
      category: 'system',
      label: 'Derived claim evidence',
    });
    let repair: RecordedEvidencePackageInput['repair'];
    if (repairScope) {
      const selection: RecipeRepairSelection = {
        schemaVersion: 1,
        repairId: repairScope.repairId,
        scopeDigest: recipeRepairScopeDigest(repairScope),
        recipeRunId,
        claims: selectRepairClaimSources(repairScope, claims.criteria),
      };
      await writeFileWithinRoot(
        artifactsDir,
        RECIPE_REPAIR_SCOPE_FILE,
        `${JSON.stringify(repairScope, null, 2)}\n`,
      );
      await writeFileWithinRoot(
        artifactsDir,
        RECIPE_REPAIR_SELECTION_FILE,
        `${JSON.stringify(selection, null, 2)}\n`,
      );
      artifactWriter.register({
        path: RECIPE_REPAIR_SCOPE_FILE,
        type: 'json',
        category: 'system',
        label: 'Retained repair scope',
      });
      artifactWriter.register({
        path: RECIPE_REPAIR_SELECTION_FILE,
        type: 'json',
        category: 'system',
        label: 'Engine claim-source selection',
      });
      repair = { scope: repairScope, selection };
    }
    const summary: SummaryDocument = {
      // One observation per run; harness callers refuse source drift at their end snapshot.
      ...runSource,
      recipeRunId,
      flow: flow.finish(status, request.stopAfterNode !== undefined, true),
      invocationDigest: digestRecipeDocument(invocation),
      status,
      ...summarizeTraceCounts(trace),
      startedAt: startedAt.toISOString(),
      endedAt: endedAt.toISOString(),
      durationMs: endedAt.getTime() - startedAt.getTime(),
      harness: {
        name: '@farmslot/recipe-runner',
        version: RECIPE_RUNNER_VERSION,
        action_manifest_schema: this.#actionManifest.$schema,
      },
      ...(this.#runnerProvenance ? { runner: this.#runnerProvenance } : {}),
      ...(libraryResolution
        ? { recipeLibraries: buildRecipeLibrarySummary(libraryResolution) }
        : {}),
      ...(request.hud ? { hud: request.hud } : {}),
      ...(request.selection ? { recipeSelection: request.selection } : {}),
      ...(request.taskActions?.length ? { taskActions: request.taskActions } : {}),
      ...(request.stopAfterNode !== undefined ? { stopAfterNode: request.stopAfterNode } : {}),
    };
    const summaryPath = path.join(artifactsDir, 'summary.json');
    const artifactManifestPath = path.join(artifactsDir, 'artifact-manifest.json');
    const result: RecipeRunResult = {
      status,
      summaryPath,
      tracePath,
      artifactManifestPath,
      recipePath,
      claimsPath,
      claims,
      ...(captureInterruption ? { captureInterruption } : {}),
    };
    const manifestMetadata: Record<string, unknown> = {};
    const summaryFields = new Set([
      ...Object.keys(summary),
      'runner',
      'hud',
      'recipeLibraries',
      'recipeSelection',
      'taskActions',
      'stopAfterNode',
    ]);
    const manifestFields = new Set([
      'version',
      'runStatus',
      'provenance',
      'artifacts',
      'comparisonDependencies',
    ]);
    let finalizing = true;
    const assertFinalizing = () => {
      if (!finalizing) throw new Error('Recipe artifact finalization has closed.');
    };
    const annotate = (
      target: object,
      ownedFields: Set<string>,
      metadata: Readonly<Record<string, unknown>>,
    ) => {
      assertFinalizing();
      for (const key of Object.keys(metadata)) {
        if (ownedFields.has(key)) throw new Error(`Host metadata cannot replace ${key}.`);
      }
      Object.assign(target, metadata);
    };
    let finalizationFailed = false;
    let finalizationError: unknown;
    try {
      await request.finalizeArtifacts?.({
        artifactsDir,
        result,
        summary: summary as SummaryDocument & Record<string, unknown>,
        trace,
        artifacts: () => artifactWriter.list(),
        register: (entry) => {
          assertFinalizing();
          artifactWriter.register(entry);
        },
        annotateSummary: (metadata) => annotate(summary, summaryFields, metadata),
        annotateManifest: (metadata) => annotate(manifestMetadata, manifestFields, metadata),
      });
    } catch (error) {
      // Retain the completed execution and any registered diagnostics, then surface closeout failure.
      finalizationFailed = true;
      finalizationError = error;
    } finally {
      finalizing = false;
    }
    comparisons.inputs = await refreshRetainedComparisons(comparisons.references, artifactsDir);
    await summaryWriter.write(summary);
    await artifactWriter.writeEvidenceManifest(
      claims,
      comparisons.inputs,
      request.comparisonSnapshot,
    );
    if (comparisons.references.length)
      manifestMetadata.comparisonDependencies = comparisons.references;
    await artifactWriter.write(status, this.#runnerProvenance, manifestMetadata);
    await artifactWriter.removePendingFlow();

    const packageInput: RecordedEvidencePackageInput = {
      comparisonDependencies: comparisons.inputs,
      invocation,
      ...(repair ? { repair } : {}),
      recipeRunId,
      claims,
      artifactDigests: Object.fromEntries([
        ...segments.map((segment) => [segment.videoPath, segment.videoDigest]),
        ...(comparisons.inputs ?? []).flatMap((child) =>
          Object.entries(child.input.artifactDigests).map(([file, digest]) => [
            `${child.artifactRoot}/${file}`,
            digest,
          ]),
        ),
      ]),
      timelines: Object.fromEntries(
        segments
          .filter((segment) => segment.timelinePath)
          .map((segment) => [segment.timelinePath!, timelines.get(segment.videoPath)!]),
      ),
      recipe,
      resolvedRecipes: Object.fromEntries(
        [...dependencyResolution.recipes.values()].map((entry) => [
          entry.provenance.digest!,
          entry.document,
        ]),
      ),
      recipeResolution: dependencyResolution.document,
      trace,
      summary,
      manifest: {
        ...manifestMetadata,
        version: 1,
        runStatus: status,
        ...(this.#runnerProvenance ? { provenance: { runner: this.#runnerProvenance } } : {}),
        artifacts: artifactWriter.list(),
      },
      artifactPaths: [
        'recipe.json',
        'summary.json',
        'trace.json',
        'artifact-manifest.json',
        'recipe-resolution.json',
        ...(comparisons.inputs ?? []).flatMap((child) =>
          (child.input.artifactPaths ?? []).map((file) => `${child.artifactRoot}/${file}`),
        ),
        ...artifactWriter.list().map((entry) => entry.path),
      ],
    };
    const packageValidation = validateRecordedEvidencePackage(packageInput);
    let retainedPackageBytes = 0;
    if (comparisons.references.length)
      for (const file of new Set([
        ...artifactWriter.list().map((entry) => entry.path),
        'artifact-manifest.json',
      ]))
        retainedPackageBytes += (await statFileWithinRoot(artifactsDir, file)).size;
    if (retainedPackageBytes + comparisons.retainedBytes > totalByteBudget)
      throw new Error(
        'The selected package and comparison dependencies exceed the execution byte budget.',
      );
    if (packageValidation.status === 'invalid') {
      throw new Error(
        `Generated artifact package is invalid: ${packageValidation.findings
          .map((finding) => `${finding.code} ${finding.path}`)
          .join(', ')}`,
      );
    }

    if (finalizationFailed) throw finalizationError;
    if (repair) result.selectedClaims = selectedRecipeClaims(packageInput);
    return result;
  }

  #createExecutionContext({
    nodeId,
    recipe,
    projectRoot,
    artifactsDir,
    env,
    outputs,
    getOutput,
    registerArtifact,
    runFileOffsets,
    recording,
  }: {
    nodeId: string;
    recipe: unknown;
    projectRoot: string;
    artifactsDir: string;
    env: Record<string, string | undefined>;
    outputs: ReadonlyMap<string, unknown>;
    getOutput: (nodeId: string) => unknown;
    registerArtifact(entry: RecipeArtifactManifestEntry): void;
    runFileOffsets: ReadonlyMap<string, number>;
    recording?: RunVideoRecording;
  }): Parameters<ActionHandler['execute']>[1] {
    return {
      nodeId,
      recipe,
      projectRoot,
      artifactsDir,
      env,
      outputs,
      getOutput,
      ...(recording?.recording.snapshot
        ? {
            captureRecordingSnapshot: async (relativePath: string) => {
              const relative = normalizeRelativePath(relativePath);
              if (!relative.endsWith('.png'))
                throw new Error('Recording snapshots must use a PNG artifact path.');
              const dir = await mkdtemp(path.join(recording.stagingRoot, 'snapshot-'));
              const staged = path.join(dir, 'frame.png');
              const evidence = await recording.recording.snapshot!(staged);
              await copyFileWithinRoots(dir, 'frame.png', artifactsDir, relative);
              // Keep the provider's source path in its raw sidecar; the action output
              // maps it to the published artifact path without rewriting capture facts.
              return {
                ...evidence,
                sourceOutput: evidence.output,
                output: relative,
                ...(evidence.fallbackFrom
                  ? {}
                  : { videoPath: recordedVideoPath(Number(evidence.segmentIndex ?? 0)) }),
              };
            },
          }
        : {}),
      resolveProjectPath(relativePath: string) {
        return path.join(projectRoot, normalizeRelativePath(relativePath));
      },
      resolveArtifactPath(relativePath: string) {
        return path.join(artifactsDir, normalizeRelativePath(relativePath));
      },
      getRunFileOffset(relativePath: string) {
        return runFileOffsets.get(normalizeRelativePath(relativePath).split(path.sep).join('/'));
      },
      registerArtifact(entry: RecipeArtifactManifestEntry) {
        registerArtifact(entry);
      },
      logger: this.#logger,
    };
  }

  #videoRecorder(): VideoRecorder {
    return this.#recording?.videoRecorder ?? createCaptureHelperVideoRecorder();
  }

  async #startRunVideoRecording({
    recorder,
    videoOptions,
    recipe,
    projectRoot,
    artifactsDir,
    env,
    signal,
  }: {
    recorder: VideoRecorder;
    videoOptions: RecipeVideoRecordingOptions;
    recipe: unknown;
    projectRoot: string;
    artifactsDir: string;
    env: Record<string, string | undefined>;
    signal?: AbortSignal;
  }): Promise<RunVideoRecording> {
    const node = {
      action: 'record.video',
      intent: 'Record the recipe run when motion proof is useful',
    };
    const resolvedTarget =
      videoOptions.target ??
      (await this.#recording?.targetProvider?.resolveRecordingTarget({
        nodeId: 'recipe-run',
        node,
        recipe,
        projectRoot,
        artifactsDir,
        env,
        scope: 'run',
      }));
    if (!resolvedTarget) {
      throw new Error(
        'UI recording requires a target. Provide a project RecordingTargetProvider or disable recording with a reason.',
      );
    }
    const validation = validateRecipeRecordingTarget(resolvedTarget);
    if (validation.status !== 'valid')
      throw new RecipeExecutionError(
        'environment',
        validation.findings.map((finding) => finding.message).join('; '),
      );
    // Admission and backend start use the same immutable provider-resolved identity.
    const target = Object.freeze({ ...resolvedTarget });
    const relativePath = recordedVideoPath(0);
    const stagingRoot = await mkdtemp(path.join(os.tmpdir(), 'farmslot-recipe-video-'));
    const stagingRelativePath = 'recipe-run.mp4';
    const outputPath = path.join(stagingRoot, stagingRelativePath);
    let admission: RecordingAdmissionLease | undefined;
    let releaseFailure: string | undefined;
    let recording: ActiveVideoRecording;
    try {
      admission = await this.#recording?.admission?.acquire({
        backend: recorder.name,
        target,
        projectRoot,
        artifactsDir,
      });
      const backend = await startSegmentedRecording(recorder, {
        outputPath,
        target,
        maxFps: videoOptions.maxFps,
        maxSize: videoOptions.maxSize,
        nodeId: 'recipe-run',
        record: 'full_run',
        signal,
      });
      recording = {
        ...backend,
        async stop() {
          let result: Awaited<ReturnType<ActiveVideoRecording['stop']>>;
          try {
            result = await backend.stop();
          } catch (error) {
            try {
              await admission?.release();
            } catch (releaseError) {
              throw new AggregateError(
                [error, releaseError],
                'Recording stop and admission release failed.',
              );
            }
            throw error;
          }
          try {
            await admission?.release();
          } catch (error) {
            // Completed originals remain usable; the caller records failed lease cleanup separately.
            releaseFailure = errorMessage(error);
          }
          return result;
        },
      };
    } catch (error) {
      await removePartialRunVideoOutput(outputPath, this.#logger);
      await rm(stagingRoot, { recursive: true, force: true });
      try {
        await admission?.release();
      } catch (releaseError) {
        throw new AggregateError(
          [error, releaseError],
          'Recording start and admission release failed.',
        );
      }
      throw error;
    }
    const entry: RecipeArtifactManifestEntry = {
      path: relativePath,
      type: 'video',
      mimeType: 'video/mp4',
      category: 'proof',
      label: 'Recipe run video',
      record: 'full_run',
      recorder: {
        name: recorder.name,
        ...(recorder.version ? { version: recorder.version } : {}),
        ...(recorder.platform ? { platform: recorder.platform } : {}),
        target: manifestTarget(target),
      },
      ...(videoOptions.maxFps != null ? { maxFps: videoOptions.maxFps } : {}),
    };
    return {
      get releaseFailure() {
        return releaseFailure;
      },
      recording: boundRecording(recording, outputPath, videoOptions),
      entry,
      outputPath,
      stagingRoot,
      stagingRelativePath,
      artifactsDir,
    };
  }

  async #stopRunVideoRecording(
    runRecording: RunVideoRecording,
    traceWriter: TraceWriter,
    artifactWriter: JsonArtifactWriter,
    runStartedAt: Date,
  ): Promise<{
    videos: { entry: RecipeArtifactManifestEntry; timing?: RecipeVideoTiming }[];
    interruption?: RecipeRunCaptureInterruption;
    releaseFailure?: string;
  }> {
    const result = await runRecording.recording.stop();
    const releaseFailure = runRecording.releaseFailure;
    if (releaseFailure)
      traceWriter.record({
        nodeId: 'recipe-run:video',
        action: 'record.video',
        startedAt: runStartedAt.toISOString(),
        endedAt: new Date().toISOString(),
        durationMs: Date.now() - runStartedAt.getTime(),
        ok: false,
        cause_class: 'environment',
        error_code: 'RECORDING_ADMISSION_RELEASE_FAILED',
        error: releaseFailure,
      });
    if (!result.segments.length) throw new Error('Recorder returned no original media segments.');
    const interruption = result.interruption
      ? runCaptureInterruption(result.interruption, recordedVideoPath(result.segments.length - 1))
      : undefined;
    if (interruption) traceWriter.record(captureInterruptedTraceEntry(interruption, runStartedAt));
    const videos: { entry: RecipeArtifactManifestEntry; timing?: RecipeVideoTiming }[] = [];
    for (const [index, segment] of result.segments.entries()) {
      const source = normalizeRelativePath(segment.path);
      await assertVideoOutputReady(path.join(runRecording.stagingRoot, source));
      const relativePath = recordedVideoPath(index);
      await copyFileWithinRoots(
        runRecording.stagingRoot,
        source,
        runRecording.artifactsDir,
        relativePath,
      );
      if (segment.timingEvidencePath && segment.timing) {
        const evidencePath = `${relativePath}.capture.json`;
        await copyFileWithinRoots(
          runRecording.stagingRoot,
          segment.timingEvidencePath,
          runRecording.artifactsDir,
          evidencePath,
        );
        artifactWriter.register({
          path: evidencePath,
          type: 'json',
          category: 'system',
          label: 'Native recording and snapshot timing',
        });
      }
      const entry: RecipeArtifactManifestEntry = {
        ...runRecording.entry,
        path: relativePath,
        sha256: (await digestFileWithinRoot(runRecording.artifactsDir, relativePath)).slice(7),
        ...(segment.recorder ? { recorder: segment.recorder } : {}),
        ...(segment.gapBefore ? { metadata: { gapBefore: true } } : {}),
        ...(result.interruption && index === result.segments.length - 1
          ? { interruption: result.interruption }
          : {}),
        ...(!segment.timing
          ? {
              timelineUnavailableReason:
                segment.timingUnavailableReason ?? 'Recorder does not provide timeline alignment.',
            }
          : {}),
      };
      artifactWriter.register(entry);
      videos.push({ entry, ...(segment.timing ? { timing: segment.timing } : {}) });
    }
    await rm(runRecording.stagingRoot, { recursive: true, force: true });
    return {
      videos,
      ...(interruption ? { interruption } : {}),
      ...(releaseFailure ? { releaseFailure } : {}),
    };
  }

  #hudAction(): string | undefined {
    if (this.#hud === false || this.#hud?.enabled === false) return undefined;
    return this.#adapters.has('app.hud') ? 'app.hud' : undefined;
  }

  async #publishHudProgressOrRecord(
    traceWriter: TraceWriter,
    status: 'running' | 'pass' | 'fail',
    event: {
      nodeId: string;
      action: string;
      node: Record<string, unknown>;
      recipe: unknown;
      index: number;
      total: number;
      flow?: RecipeFlowUpdate;
      context: Parameters<ActionHandler['execute']>[1];
      error?: string;
    },
    hud: RecipeHudOptions | false,
  ): Promise<boolean> {
    const startedAt = new Date();
    try {
      await this.#publishHudProgress(status, event, hud);
      return true;
    } catch (error) {
      // HUD is first-class when advertised, so rendering failures fail the run.
      // They are still recorded instead of aborting artifact package writing.
      const message = error instanceof Error ? error.message : String(error);
      traceWriter.record({
        nodeId: `${event.nodeId}:hud:${status}`,
        action: 'app.hud',
        startedAt: startedAt.toISOString(),
        endedAt: new Date().toISOString(),
        durationMs: Date.now() - startedAt.getTime(),
        ok: false,
        cause_class: 'harness',
        error: message,
      });
      this.#logger.error(`app.hud ${status} update failed for ${event.nodeId}: ${message}`);
      return false;
    }
  }

  async #publishHudProgress(
    status: 'running' | 'pass' | 'fail',
    event: {
      nodeId: string;
      action: string;
      node: Record<string, unknown>;
      recipe: unknown;
      index: number;
      total: number;
      flow?: RecipeFlowUpdate;
      context: Parameters<ActionHandler['execute']>[1];
      error?: string;
    },
    hud: RecipeHudOptions | false,
  ): Promise<void> {
    const hudAction = this.#hudAction();
    if (!hudAction || event.action === hudAction) return;
    const adapter = this.#adapters.get(hudAction);
    if (!adapter) return;
    await verifyExecutableSource(adapter, `Action ${hudAction}`);
    await adapter.execute(buildHudNode(status, event, hud), event.context);
  }

  async #publishRunHud(
    status: RecipeRunStatus,
    request: {
      recipe: unknown;
      projectRoot: string;
      artifactsDir: string;
      env: Record<string, string | undefined>;
      outputs: ReadonlyMap<string, unknown>;
      flow?: RecipeFlowUpdate;
    },
    hud: RecipeHudOptions | false,
  ): Promise<void> {
    const hudAction = this.#hudAction();
    if (!hudAction) return;
    const adapter = this.#adapters.get(hudAction);
    if (!adapter) return;
    await verifyExecutableSource(adapter, `Action ${hudAction}`);
    const context = {
      nodeId: 'recipe-complete',
      recipe: request.recipe,
      projectRoot: request.projectRoot,
      artifactsDir: request.artifactsDir,
      env: request.env,
      outputs: request.outputs,
      getOutput(nodeId: string) {
        if (!request.outputs.has(nodeId)) throw new Error(`No output recorded for node ${nodeId}.`);
        return request.outputs.get(nodeId);
      },
      resolveProjectPath(relativePath: string) {
        return path.join(request.projectRoot, normalizeRelativePath(relativePath));
      },
      resolveArtifactPath(relativePath: string) {
        return path.join(request.artifactsDir, normalizeRelativePath(relativePath));
      },
      getRunFileOffset() {
        return undefined;
      },
      registerArtifact() {},
      logger: this.#logger,
    };
    await adapter.execute(
      {
        action: hudAction,
        title: this.#hudTitle(request.recipe),
        status,
        node_id: 'recipe-complete',
        phase: 'complete',
        flow: 'run',
        detail: status === 'pass' ? 'Recipe completed' : 'Recipe failed',
        text: status === 'pass' ? 'Recipe completed' : 'Recipe failed',
        display: hud ? hud.display : undefined,
        progress: { complete: true },
        ...(request.flow ? { recipe_flow: request.flow } : {}),
      },
      context,
    );
  }

  #hudTitle(recipe: unknown): string {
    if (this.#hud && this.#hud.title) return this.#hud.title;
    if (isRecord(recipe) && typeof recipe.title === 'string') return recipe.title;
    return 'Recipe run';
  }
}

/** `promise`, unless `signal` aborts first. */
function untilAborted<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return promise;
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    if (signal.aborted) return abort();
    signal.addEventListener('abort', abort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', abort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', abort);
        reject(error);
      },
    );
  });
}

function recordedVideoPath(index: number): string {
  return index === 0 ? 'videos/recipe-run.mp4' : `videos/recipe-run-${index}.mp4`;
}

interface RunVideoRecording {
  readonly releaseFailure?: string;
  recording: ActiveVideoRecording;
  entry: RecipeArtifactManifestEntry;
  outputPath: string;
  stagingRoot: string;
  stagingRelativePath: string;
  artifactsDir: string;
}

function buildRecipeLibrarySummary(resolution: RecipeLibraryResolution): RecipeLibrarySummary {
  return {
    sources: resolution.sources,
    shadowed: collectShadowedRecipes(resolution),
  };
}

function collectShadowedRecipes(
  resolution: RecipeLibraryResolution,
): RecipeLibrarySummary['shadowed'] {
  return [...resolution.recipes.values()]
    .filter((recipe) => !recipe.aliasFor)
    .filter((recipe) => recipe.shadows.length > 0)
    .map((recipe) => ({
      ref: recipe.ref,
      source: recipe.source,
      file: recipe.file,
      shadows: recipe.shadows,
    }));
}

function rootRecipeRef(
  sourceRecipePath: string | undefined,
  recipes: ReadonlyMap<string, ResolvedLibraryRecipe>,
  digest: string,
): string {
  if (sourceRecipePath) {
    const resolvedPath = path.resolve(sourceRecipePath);
    const match = [...recipes.values()].find(
      (recipe) => !recipe.aliasFor && path.resolve(recipe.path) === resolvedPath,
    );
    if (match) return match.ref;
    return rootResolutionRef(digest);
  }
  return rootResolutionRef(digest);
}

function normalizeVideoRecordingOptions(
  input: RecipeRunRequest['recordVideo'],
  needsUi: boolean,
  reason?: string,
): RecipeVideoRecordingOptions & { mode: 'off' | 'full-run' } {
  if (input === undefined && !needsUi) return { mode: 'off' };
  if (input === false || input === 'off' || (typeof input === 'object' && input.mode === 'off')) {
    const offReason = (typeof input === 'object' ? input.reason : undefined) ?? reason;
    if (needsUi && !offReason?.trim())
      throw new Error('Disabling UI recording requires recordingReason.');
    return { mode: 'off', ...(offReason ? { reason: offReason } : {}) };
  }
  const mode =
    typeof input === 'string'
      ? input
      : typeof input === 'object'
        ? (input.mode ?? 'full-run')
        : 'full-run';
  const options = {
    maxFps: DEFAULT_RECORDED_EVIDENCE_POLICY.maxFps,
    maxSize: DEFAULT_RECORDED_EVIDENCE_POLICY.maxSize,
    maxDurationMs: DEFAULT_RECORDED_EVIDENCE_POLICY.maxDurationMs,
    maxBytes: DEFAULT_RECORDED_EVIDENCE_POLICY.maxBytes,
    stillFormat: DEFAULT_RECORDED_EVIDENCE_POLICY.stillFormat,
    ...(typeof input === 'object' ? input : {}),
    mode: normalizeVideoRecordingMode(mode).mode,
  };
  if (options.stillFormat !== 'webp' && options.stillFormat !== 'png')
    throw new Error(
      `Recording stillFormat must be webp or png, got ${JSON.stringify(options.stillFormat)}.`,
    );
  for (const key of ['maxFps', 'maxSize', 'maxDurationMs', 'maxBytes'] as const) {
    if (!Number.isFinite(options[key]) || options[key] <= 0)
      throw new Error(`Recording ${key} must be finite and positive.`);
  }
  if (
    options.maxDurationMs > DEFAULT_RECORDED_EVIDENCE_POLICY.maxDurationMs ||
    options.maxBytes > DEFAULT_RECORDED_EVIDENCE_POLICY.maxBytes
  )
    throw new Error('Recording policy exceeds the execution duration/byte limits.');
  return options;
}

function normalizeVideoRecordingMode(mode: unknown): { mode: 'off' | 'full-run' } {
  if (mode === 'off') return { mode: 'off' };
  if (mode === 'full-run') return { mode: 'full-run' };
  if (mode === 'proof-window' || mode === 'proof_window') {
    throw new Error(
      'recordVideo proof-window mode is reserved for future focused clips; use full-run for phase 1.',
    );
  }
  throw new Error(`recordVideo mode must be full-run or off, got ${JSON.stringify(mode)}.`);
}

async function assertVideoOutputReady(outputPath: string): Promise<void> {
  let stats: Awaited<ReturnType<typeof stat>>;
  try {
    stats = await stat(outputPath);
  } catch {
    throw new Error(`Recording output is missing: ${outputPath}`);
  }
  if (stats.size <= 0) throw new Error(`Recording output is empty: ${outputPath}`);
}

/** A repair is a complete execution of the full registration under a valid gateway scope. */
function assertRecipeRepairRequest(request: RecipeRunRequest): void {
  const { scope, sourceRoots } = request.repairScope!;
  const validation = validateRecipeRepairScope(scope);
  const refuse = (message: string) => {
    throw new RecipeResolutionError(
      'RECIPE_REPAIR_SCOPE_INVALID',
      message,
      'run the repair recipe from its task while the gateway repair is active',
    );
  };
  if (validation.status !== 'valid')
    refuse(
      `Repair scope is invalid: ${validation.findings.map((finding) => finding.message).join(' ')}`,
    );
  if (request.stopAfterNode !== undefined) refuse('A repair must run its complete graph.');
  if (digestRecipeDocument(request.claims ?? null) !== digestRecipeDocument(scope.claims))
    refuse('A repair must keep the full task registration.');
  for (const source of scope.sources)
    if (!sourceRoots[source.recipeRunId])
      refuse(`Repair source ${source.recipeRunId} is not available to this task.`);
}
