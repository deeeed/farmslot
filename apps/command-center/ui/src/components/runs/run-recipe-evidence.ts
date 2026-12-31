import { html, LitElement, nothing, type PropertyValues } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';

import {
  type ArtifactRef,
  Methods,
  type RecipeRunArtifactGroup,
  type Run,
  type RunRecipeRunsForRunResult,
  type SlotStatus,
} from '@farmslot/protocol';
import { resourceQuery } from '@farmslot/protocol/client-cache';

import '../shared/media-lightbox.js';

import { navigateHash } from '../../utils/url-state.js';
import { requestProjectConfigs } from '../dispatch/dispatch-wizard-loaders.js';
import { parseEvidenceManifestEntries } from '../recipe/recipe-evidence-manifest.js';
import {
  computeRecipeEvidenceArtifacts,
  effectiveRecipeJsonForSelection,
  type RecipeEvidenceResult,
  traceEntriesToEvidenceManifest,
} from '../recipe/recipe-evidence-model.js';
import {
  pickRecipeEvidence,
  readRecipeEvidence,
  type RecipeEvidenceSelection,
} from '../recipe/recipe-evidence-url-state.js';
import {
  ownRecipeFiles,
  recipeArtifactUrl,
  recipeFileKept,
  recipeViewerFiles,
  selectedIncludedRecipe,
  shownRecipeArtifact,
} from '../recipe/recipe-evidence-view.js';
import type { RecipeCockpitView } from '../recipe/recipe-quality-cockpit.js';
import { createRunRecipeHostEntry, type RecipeHostEntry } from '../recipe/recipe-quality-hosts.js';
import { recipeReplaySlot } from '../recipe/recipe-rerun-model.js';
import { replayedRecipeRunId, selectedRecipeRun } from '../shared/recipe-run-selection-model.js';
import { readFailureText, ResourceQueryController } from '../shared/resource-query-controller.js';
import type { CaptionSource } from '../shared/screenshot-caption.js';
import { StoredTextFile } from '../shared/stored-text-file.js';
import { isVisualRecipeArtifact } from '../workspace/recipe-artifact-kind.js';
import type { RecipeCompleteDetail } from '../workspace/recipe-output-panel.js';
import {
  loadRecipeRunnerUiOptionsForProject,
  recipeRunnerUiOptions,
} from '../workspace/recipe-runner-options-model.js';

import {
  isRunDetailHashForRun,
  recipeEvidenceFromRunDetailHash,
  runDetailRecipeEvidenceHash,
} from './run-detail-url-state.js';
import {
  renderRecipeAttempts,
  renderRecipeDefinition,
  renderRecipeFiles,
  renderRecipeReplay,
  renderRecipeSummary,
} from './run-recipe-evidence-renderers.js';
import { runRecipeEvidenceStyles } from './run-recipe-evidence-styles.js';
import { attemptScreenshotCaptions } from './run-screenshot-captions.js';

/** One attempt as the address picks it, with the files and recipe it shows. */
export interface ShownRecipe {
  attempt: RecipeRunArtifactGroup | null;
  host: RecipeHostEntry;
  recipeJson: string | null;
  /** The included recipe picked instead of the main one. */
  included: ArtifactRef | null;
  evidence: RecipeEvidenceResult;
  droppedVideos: number;
  artifact: ArtifactRef | null;
  /** The address names a file this attempt does not have. */
  artifactMissing: boolean;
}

/** Folded parts of the recipe evidence. */
export type RecipeEvidenceSection = 'attempts' | 'included' | 'files' | 'quality' | 'recipe';

/** A run's recipe attempts: their evidence, their recipe and its replay. The address holds the pick. */
@customElement('run-recipe-evidence')
export class RunRecipeEvidence extends LitElement {
  static override styles = runRecipeEvidenceStyles;

  @property({ attribute: false }) run!: Run;
  @property({ attribute: false }) slots: readonly SlotStatus[] = [];
  @property({ type: Boolean }) actionsBlocked = false;
  /** Throws when the run on screen is not current; read when a replay starts. */
  @property({ attribute: false, hasChanged: () => false }) requireCurrentRun?: () => void;

  @state() recipeView: RecipeCockpitView = 'graph';
  @state() folded: ReadonlySet<RecipeEvidenceSection> = new Set(['quality']);
  @state() runnerOptions = recipeRunnerUiOptions(null);
  /** A replay is running from what is on screen. */
  @state() replaying = false;
  /** The address of an image, video or sound that did not load. */
  @state() brokenMedia = '';
  /** The replay that passed, until the run lists the attempt it made. */
  @state() awaitedReplay = '';

  readonly recipes = new ResourceQueryController<RunRecipeRunsForRunResult>(this, () => {
    // A file that could not be read may have arrived with these attempts.
    this.retryFiles = true;
    this.brokenMedia = '';
    this.showReplayedAttempt();
  });
  private retryFiles = false;
  readonly includedFile = new StoredTextFile(this);
  readonly manifestFile = new StoredTextFile(this);
  private readonly attemptFile = new StoredTextFile(this);
  readonly artifactFile = new StoredTextFile(this);
  /** Titles the screenshots of the attempt on show, from its own manifest. */
  captions: CaptionSource | null = null;
  private captionedText = '';
  selection: RecipeEvidenceSelection = readRecipeEvidence(new URLSearchParams());
  shown: ShownRecipe | null = null;
  /** The panel has its content, and so its height. */
  settled = false;
  private readonly onAddressChange = () => this.requestUpdate();

  override connectedCallback(): void {
    super.connectedCallback();
    window.addEventListener('hashchange', this.onAddressChange);
  }

  override disconnectedCallback(): void {
    super.disconnectedCallback();
    window.removeEventListener('hashchange', this.onAddressChange);
  }

  get attempts(): readonly RecipeRunArtifactGroup[] {
    return (this.recipes.belongsToWorkspace && this.recipes.state.data?.recipeRuns) || [];
  }

  /** The address names an attempt the run does not list. */
  get attemptMissing(): boolean {
    const { attempt } = this.selection;
    return Boolean(attempt) && !this.attempts.some((group) => group.id === attempt);
  }

  get replaySlot(): SlotStatus | null {
    return recipeReplaySlot(this.run, this.slots);
  }

  get replaySlotId(): string {
    return this.replaySlot?.slot ?? this.run.slotId ?? '';
  }

  get readFailure(): string {
    return readFailureText(this.recipes) ?? '';
  }

  protected override willUpdate(changed: PropertyValues<this>): void {
    if (changed.has('run')) {
      const previous = changed.get('run');
      if (previous?.id !== this.run.id) {
        this.awaitedReplay = '';
        this.replaying = false;
      }
      if (previous?.project !== this.run.project) void this.loadRunnerOptions(this.run.project);
      this.recipes.setQuery(
        resourceQuery<RunRecipeRunsForRunResult>(Methods.RUN_RECIPE_RUNS_FOR_RUN, {
          runId: this.run.id,
        }),
      );
    }
    this.selection = recipeEvidenceFromRunDetailHash(this.run.id);
    // Saving a replay can replace the attempt it started from. That one stays until the replay ends.
    if (!this.attemptMissing) this.shown = this.resolveShown();
    else if (!this.replaying) this.shown = null;
    this.retryFiles = false;
  }

  protected override updated(): void {
    if (this.settled || !(this.shown || this.recipes.ready)) return;
    this.settled = true;
    this.dispatchEvent(new Event('recipe-evidence-settled'));
  }

  private async loadRunnerOptions(project: string): Promise<void> {
    const options = await loadRecipeRunnerUiOptionsForProject(project, requestProjectConfigs);
    if (this.run.project === project) this.runnerOptions = options;
  }

  artifactUrl(artifact: Pick<ArtifactRef, 'path'>, attempt = this.shown?.attempt): string {
    const manifest = attempt?.artifactManifest ?? this.shown?.host.artifactManifest;
    return recipeArtifactUrl({
      runId: this.run.id,
      artifactPath: artifact.path,
      artifactManifest: manifest,
      selectedRun: attempt,
    });
  }

  private resolveShown(): ShownRecipe | null {
    const { selection } = this;
    // A replay of a recipe that no attempt holds, such as a decision's, has no id to keep in the
    // address. Its source stays all the same when the run lists its first attempt meanwhile.
    const source = this.replaying && !selection.attempt && !this.shown?.attempt ? this.shown : null;
    const attempt = source
      ? source.attempt
      : selectedRecipeRun(
          this.attempts,
          selection.attempt || this.recipes.state.data?.selectedRecipeRunId || '',
        );
    const host = source?.host ?? createRunRecipeHostEntry(this.run, this.replaySlotId, attempt);
    if (!host) return null;
    const files = host.artifactManifest ?? [];
    const read = (file: StoredTextFile, artifact: Pick<ArtifactRef, 'path'> | null | undefined) =>
      file.show(artifact ? this.artifactUrl(artifact, attempt) : '', this.retryFiles);

    const included = selectedIncludedRecipe(host, selection.recipe);
    read(this.includedFile, included);
    // The list holds what this manifest names, not the manifest.
    read(
      this.attemptFile,
      attempt?.usedTypedArtifactManifest ? { path: 'artifacts/artifact-manifest.json' } : null,
    );
    if (this.captionedText !== this.attemptFile.text) {
      this.captionedText = this.attemptFile.text;
      this.captions = attemptScreenshotCaptions(this.captionedText);
    }
    const manifest = files.find((file) => file.path.endsWith('evidence-manifest.json'));
    const trace = files.find((file) => file.path.split(/[\\/]/).pop() === 'trace.json');
    read(this.manifestFile, manifest ?? trace);
    const { entries, droppedVideoEntryCount } = readEvidenceEntries(
      this.manifestFile.text,
      Boolean(manifest),
    );
    const recipeJson = included
      ? this.includedFile.text || null
      : effectiveRecipeJsonForSelection({
          selectedRecipeDependencyJson: '',
          recipeHostRecipeJson: host.recipeJson,
          packageRunRecipeJson: this.attempts.find(
            (group) => group.groupKind === 'current-artifacts',
          )?.recipeJson,
        });
    const evidence = computeRecipeEvidenceArtifacts({
      artifactManifest: ownRecipeFiles(attempt, files),
      recipeJson,
      selectedNodeId: selection.node,
      evidenceManifest: entries,
      mode: selection.mode,
      usedTypedArtifactManifest: attempt?.usedTypedArtifactManifest ?? false,
      allowNamespacedNodeIds: Boolean(included),
    });
    const { artifact, missing } = shownRecipeArtifact({
      requested: selection.artifact,
      evidence: evidence.effectiveArtifacts,
      manifest: files,
    });
    const text = artifact && recipeFileKept(artifact) && !isVisualRecipeArtifact(artifact);
    read(this.artifactFile, text ? artifact : null);
    return {
      attempt,
      host,
      recipeJson,
      included,
      evidence,
      droppedVideos: droppedVideoEntryCount,
      artifact,
      artifactMissing: missing,
    };
  }

  /** Puts a pick in the address. What is on screen is named with its attempt, so a link keeps it. */
  select(selection: RecipeEvidenceSelection): void {
    if (!isRunDetailHashForRun(this.run.id)) return;
    const attempt = selection.attempt || this.shown?.attempt?.id || '';
    navigateHash(runDetailRecipeEvidenceHash(this.run.id, { ...selection, attempt }), 'replace');
    this.requestUpdate();
  }

  pick(pick: Parameters<typeof pickRecipeEvidence>[1]): void {
    if ('attempt' in pick) this.awaitedReplay = '';
    this.select(pickRecipeEvidence(this.selection, pick));
  }

  toggle(section: RecipeEvidenceSection): void {
    const folded = new Set(this.folded);
    if (!folded.delete(section)) folded.add(section);
    this.folded = folded;
  }

  requireReplayable(): void {
    this.requireCurrentRun?.();
    this.recipes.requireReady();
  }

  /** A replay keeps the attempt it started from, even if that was only the default one. */
  followReplay(running: boolean): void {
    this.replaying = running;
    if (running) this.select(this.selection);
  }

  /** The run saves a replay that passed; its next list of attempts then has it. */
  awaitReplay({ requestId, exitCode }: RecipeCompleteDetail): void {
    if (exitCode !== 0) return;
    this.awaitedReplay = requestId;
    this.showReplayedAttempt();
  }

  private showReplayedAttempt(): void {
    const attempt = replayedRecipeRunId(this.attempts, this.awaitedReplay);
    if (attempt) this.pick({ attempt });
  }

  private renderViewer(shown: ShownRecipe) {
    const { selection } = this;
    const { items, pairs, index } = recipeViewerFiles({
      evidence: shown.evidence.effectiveArtifacts,
      selected: shown.artifact,
      artifactUrl: (artifact) => this.artifactUrl(artifact),
    });
    const show = (patch: Partial<RecipeEvidenceSelection>) =>
      this.select({ ...selection, ...patch });
    return html`<media-lightbox
      .items=${items}
      .captions=${this.captions}
      .pairs=${pairs}
      .open=${selection.viewerOpen && index >= 0}
      .selectedIndex=${Math.max(index, 0)}
      .mode=${selection.viewerMode}
      .pairIndex=${selection.viewerPair}
      .totalItems=${items.length}
      @lightbox-close=${() => show({ viewerOpen: false })}
      @lightbox-navigate=${(event: CustomEvent<{ index: number }>) => {
        const item = items[event.detail.index];
        if (item?.path) show({ artifact: item.path });
      }}
      @lightbox-mode-change=${(event: CustomEvent<{ mode: 'single' | 'compare' }>) =>
        show({ viewerMode: event.detail.mode })}
      @lightbox-pair-navigate=${(event: CustomEvent<{ index: number }>) =>
        show({ viewerPair: event.detail.index })}
    ></media-lightbox>`;
  }

  override render() {
    const { shown } = this;
    const loading = !this.recipes.state.data && this.recipes.state.status === 'loading';
    return html`
      ${this.readFailure
        ? html`<div class="note warn" role="alert" data-testid="run-recipe-read-error">
            ${this.readFailure}
            <button type="button" @click=${() => void this.recipes.retry()}>Retry</button>
          </div>`
        : nothing}
      ${this.awaitedReplay
        ? html`<p class="note" role="status" data-testid="run-recipe-awaited">
            The replay passed. Its attempt opens here once the run has saved it.
          </p>`
        : nothing}
      ${shown ? renderRecipeSummary(this, shown) : nothing}
      ${shown ? renderRecipeReplay(this, shown) : nothing}
      ${loading
        ? html`<p class="note" role="status">Loading recipe attempts…</p>`
        : !shown && this.attemptMissing && !this.readFailure
          ? html`<p class="note warn" role="status" data-testid="run-recipe-attempt-missing">
              ${this.recipes.ready
                ? html`This link names the attempt <code>${this.selection.attempt}</code>, which
                    this run does not have. Choose another one.`
                : 'Looking for the attempt this link names…'}
            </p>`
          : nothing}
      ${renderRecipeAttempts(this)}
      ${shown
        ? html`${renderRecipeFiles(this, shown)}${renderRecipeDefinition(this, shown)}
          ${this.renderViewer(shown)}`
        : loading || this.attempts.length || this.readFailure
          ? nothing
          : html`<p class="note" data-testid="run-recipe-empty">
              No recipe for this run yet. Its evidence appears here once the worker writes
              <code>artifacts/recipe.json</code>.
            </p>`}
    `;
  }
}

/** What an evidence manifest, or a trace in its absence, says each file shows. */
function readEvidenceEntries(text: string, manifest: boolean) {
  if (!text) return { entries: [], droppedVideoEntryCount: 0 };
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    // A malformed manifest curates nothing: every file of the attempt is listed instead.
    return { entries: [], droppedVideoEntryCount: 0 };
  }
  return manifest
    ? parseEvidenceManifestEntries(json)
    : { entries: traceEntriesToEvidenceManifest(json), droppedVideoEntryCount: 0 };
}

declare global {
  interface HTMLElementTagNameMap {
    'run-recipe-evidence': RunRecipeEvidence;
  }
}
