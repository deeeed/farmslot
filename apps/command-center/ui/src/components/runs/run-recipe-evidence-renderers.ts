import { html, nothing } from 'lit';

import type { ArtifactRef, RecipeRunArtifactGroup } from '@farmslot/protocol';
import { buildArtifactUrlResolver } from '@farmslot/review-dispatch';

import '../shared/artifact-browser.js';
import '../shared/raw-content-viewer.js';
import '../workspace/recipe-runner-controls.js';

import { colors } from '../../styles/theme-tokens.js';
import { JSON_EXTS, MARKDOWN_EXTS } from '../../utils/artifact-file-types.js';
import { rewriteMarkdownArtifactUrls } from '../../utils/artifact-markdown.js';
import { renderMarkdown } from '../../utils/markdown.js';
import { recipeNodeExists, selectedRecipeRunRequestId } from '../recipe/recipe-evidence-model.js';
import {
  includedRecipeLabel,
  includedRecipes,
  recipeFileKept,
  recipeJsonFallbackWarning,
  recipeRunHelpText,
  recipeRunKindLabel,
  recipeRunSourceDetail,
  recipeRunStatusColor,
  recipeRunStatusLabel,
} from '../recipe/recipe-evidence-view.js';
import { renderRecipeQualityCockpit } from '../recipe/recipe-quality-cockpit.js';
import { slotRecipeReplayBlockReason } from '../recipe/recipe-rerun-model.js';
import { renderCollapsibleSectionHeader } from '../shared/collapsible-section-header.js';
import { gatewayMediaHtml, gatewayMediaSrc, gatewayVideoSrc } from '../shared/gateway-media-src.js';
import { renderInlineMediaElement } from '../shared/media-preview-pane.js';
import { isAudioPath } from '../shared/workspace-file-preview.js';
import { slotViewHash } from '../slot-view/slot-view-url-state.js';
import {
  isImageRecipeArtifact,
  isVideoRecipeArtifact,
  isVisualRecipeArtifact,
} from '../workspace/recipe-artifact-kind.js';
import type { RecipeCompleteDetail } from '../workspace/recipe-output-panel.js';
import {
  dedupeWorkspaceEvidenceArtifacts,
  renderWorkspaceEvidencePreview,
} from '../workspace/workspace-evidence-preview.js';

import type {
  RecipeEvidenceSection,
  RunRecipeEvidence,
  ShownRecipe,
} from './run-recipe-evidence.js';
import { attemptScreenshotCaptions } from './run-screenshot-captions.js';

/** Thumbnails above the file list; the list has the rest. */
const MAX_THUMBNAILS = 8;

function renderSection(
  view: RunRecipeEvidence,
  section: RecipeEvidenceSection,
  label: string,
  body: () => unknown,
) {
  const folded = view.folded.has(section);
  return html`<div class="card" data-testid="run-recipe-${section}">
    ${renderCollapsibleSectionHeader(label, folded, () => view.toggle(section))}
    ${folded ? nothing : body()}
  </div>`;
}

export function renderRecipeSummary(view: RunRecipeEvidence, { attempt, host }: ShownRecipe) {
  const { recipe, node } = view.selection;
  return html`<strong>${host.provenanceLabel}</strong>
    <div class="row">
      <span class="chip" data-testid="run-recipe-shown-attempt"
        >Attempt: ${attempt?.label ?? 'None'}</span
      >
      <span class="chip">Recipe: ${includedRecipeLabel(host, recipe)}</span>
      ${node ? html`<span class="chip">Step: ${node}</span>` : nothing}
    </div>
    <p class="note">${recipeRunHelpText(attempt)}</p>`;
}

/** Replay of the picked attempt or included recipe on the run's slot, or why it cannot run. */
export function renderRecipeReplay(
  view: RunRecipeEvidence,
  { attempt, host, recipeJson, included }: ShownRecipe,
) {
  if (!recipeJson) return nothing;
  const slotId = view.replaySlotId;
  const selectedRecipeRunId = selectedRecipeRunRequestId(attempt) ?? '';
  const blocked = slotRecipeReplayBlockReason({
    slot: view.replaySlot,
    run: view.run,
    slotId,
    effectiveRecipeJson: recipeJson,
    canRerun: host.capabilities.canRerun,
    selectedRecipeRunId,
  });
  if (blocked)
    return html`<p class="warn" data-testid="run-recipe-replay-blocked">
      ${blocked}
      ${slotId
        ? html`<a href=${slotViewHash({ slotId, runId: view.run.id })}>Open ${slotId}</a>`
        : nothing}
    </p>`;
  const complete = (event: CustomEvent<RecipeCompleteDetail>) => view.awaitReplay(event.detail);
  return html`<recipe-runner-controls
    data-testid="run-recipe-replay"
    .disabled=${view.actionsBlocked || !view.recipes.ready}
    .beforeRun=${() => view.requireReplayable()}
    .runId=${view.run.id}
    .slotId=${slotId}
    .recipeArtifactPath=${included?.path ?? ''}
    .recipeRunId=${selectedRecipeRunId}
    .runLabel=${included ? 'Replay selected recipe' : 'Replay live recipe'}
    .description=${`Runs on ${slotId}. Follow the logs below, then inspect the new attempt.`}
    .playbackSlowMs=${view.runnerOptions.playbackSlowMs}
    .recordVideo=${view.runnerOptions.recordVideo}
    .showPlayback=${view.runnerOptions.showPlayback}
    .showArtifactAction=${view.runnerOptions.showArtifactAction}
    @running-change=${(event: CustomEvent<boolean>) => view.followReplay(event.detail)}
    @recipe-complete=${complete}
    @recipe-artifacts-request=${complete}
  ></recipe-runner-controls>`;
}

function renderAttempt(view: RunRecipeEvidence, group: RecipeRunArtifactGroup) {
  const color = recipeRunStatusColor(group);
  const source = recipeRunSourceDetail(group, view.run.taskFile);
  return html`<button
    type="button"
    class="option"
    data-testid="run-recipe-attempt"
    data-attempt=${group.id}
    data-kind=${group.groupKind}
    aria-pressed=${group.id === view.shown?.attempt?.id}
    @click=${() => view.pick({ attempt: group.id })}
  >
    <strong>${group.label}</strong>
    <span class="row">
      <span class="chip">${recipeRunKindLabel(group)}</span>
      <span class="chip" style="background:${color}22; color:${color}"
        >${recipeRunStatusLabel(group)}</span
      >
    </span>
    <span class="path">${group.recipeRunId ?? group.id}</span>
    ${source ? html`<span class="note">${source}</span>` : nothing}
  </button>`;
}

export function renderRecipeAttempts(view: RunRecipeEvidence) {
  if (!view.attempts.length) return nothing;
  return renderSection(
    view,
    'attempts',
    'Recipe attempts',
    () => html`<div class="list">${view.attempts.map((group) => renderAttempt(view, group))}</div>`,
  );
}

function renderIncludedRecipes(view: RunRecipeEvidence, { host, included }: ShownRecipe) {
  const recipes = includedRecipes(host);
  if (!recipes.length) return nothing;
  const option = (path: string) =>
    html`<button
      type="button"
      class="option"
      data-testid="run-recipe-included-option"
      aria-pressed=${path === (included?.path ?? '')}
      @click=${() => view.pick({ recipe: path })}
    >
      <strong>${includedRecipeLabel(host, path)}</strong>
      ${path ? html`<span class="path">${path}</span>` : nothing}
    </button>`;
  return renderSection(
    view,
    'included',
    'Included recipes',
    () =>
      html`<div class="list">
        ${option('')}${recipes.map(({ path }) => option(path))}
        ${view.includedFile.error
          ? html`<p class="warn">Could not load the selected recipe: ${view.includedFile.error}</p>`
          : view.includedFile.loading
            ? html`<p class="note">Loading the selected recipe…</p>`
            : nothing}
      </div>`,
  );
}

function renderThumbnails(view: RunRecipeEvidence, { attempt, evidence, artifact }: ShownRecipe) {
  const visual = dedupeWorkspaceEvidenceArtifacts(
    evidence.effectiveArtifacts.filter(
      (file) => isVisualRecipeArtifact(file) && recipeFileKept(file),
    ),
  );
  if (!visual.length)
    return html`<p class="note">No screenshots or videos in this selection. Logs are below.</p>`;
  return renderWorkspaceEvidencePreview({
    title: 'Screenshots and videos',
    captions: attemptScreenshotCaptions(view.captions, attempt),
    totalCount: visual.length,
    overflowHint: `+${visual.length - MAX_THUMBNAILS} more in the file list below.`,
    items: visual.slice(0, MAX_THUMBNAILS).map((file) => ({
      artifact: file,
      url: view.artifactUrl(file),
      selected: file.path === artifact?.path,
      openLabel: 'Select preview',
      open: () => view.pick({ artifact: file.path }),
    })),
  });
}

function renderArtifactBody(view: RunRecipeEvidence, { host }: ShownRecipe, artifact: ArtifactRef) {
  if (!recipeFileKept(artifact))
    return html`<p class="body warn" role="status" data-testid="run-recipe-file-not-kept">
      The run no longer has this file.
    </p>`;
  const url = view.artifactUrl(artifact);
  if (view.brokenMedia === url)
    return html`<p class="body warn" role="alert">Could not load this file.</p>`;
  const onError = () => (view.brokenMedia = url);
  const path = artifact.path.toLowerCase();
  const media = `display:block; width:100%; max-height:280px; object-fit:contain; background:${colors.bgBase};`;
  if (isImageRecipeArtifact(artifact))
    return renderInlineMediaElement({
      kind: 'image',
      src: gatewayMediaSrc(url),
      alt: artifact.path,
      onError,
      style: media,
    });
  if (isVideoRecipeArtifact(artifact))
    return renderInlineMediaElement({
      kind: 'video',
      src: gatewayVideoSrc(url),
      alt: artifact.path,
      onError,
      style: media,
    });
  if (isAudioPath(path))
    return renderInlineMediaElement({
      kind: 'audio',
      src: gatewayMediaSrc(url),
      alt: artifact.path,
      onError,
      style: 'display:block; width:100%;',
    });
  const { text, error, loading } = view.artifactFile;
  if (error) return html`<p class="body warn">Could not load this file: ${error}</p>`;
  if (loading) return html`<p class="body">Loading…</p>`;
  if (MARKDOWN_EXTS.test(path)) {
    const resolve = buildArtifactUrlResolver(
      host.artifactManifest?.map((file) => file.path) ?? [],
      (file) => view.artifactUrl({ path: file }),
    );
    return html`<div class="body">
      ${gatewayMediaHtml(renderMarkdown(rewriteMarkdownArtifactUrls(text, resolve)))}
    </div>`;
  }
  if (JSON_EXTS.test(path) || /\.(js|ts|txt|jsonl|log)$/.test(path))
    return html`<div class="body">
      <raw-content-viewer .content=${text} .fileName=${artifact.path}></raw-content-viewer>
    </div>`;
  return html`<p class="body">
    No preview for this file type. <a href=${url} target="_blank" rel="noopener">Open the file</a>
  </p>`;
}

function renderPreview(view: RunRecipeEvidence, shown: ShownRecipe) {
  const { artifact, artifactMissing, recipeJson } = shown;
  const { node, mode } = view.selection;
  if (artifactMissing)
    return html`<p class="warn" role="status" data-testid="run-recipe-artifact-missing">
      This attempt does not have the linked file <code>${view.selection.artifact}</code>.
    </p>`;
  if (!artifact)
    return mode === 'node'
      ? html`<p class="note">
          ${recipeNodeExists(recipeJson, node)
            ? 'No evidence is mapped to this step in this attempt.'
            : 'This attempt’s recipe does not have this step.'}
        </p>`
      : nothing;
  const viewable =
    recipeFileKept(artifact) &&
    (isVisualRecipeArtifact(artifact) || MARKDOWN_EXTS.test(artifact.path));
  return html`<div class="preview" data-testid="run-recipe-preview" data-path=${artifact.path}>
    <div class="row spread">
      <span class="path">${artifact.path}</span>
      ${viewable
        ? html`<button
            type="button"
            class="small"
            data-testid="run-recipe-open-viewer"
            @click=${() =>
              view.select({ ...view.selection, artifact: artifact.path, viewerOpen: true })}
          >
            Open
          </button>`
        : nothing}
    </div>
    ${renderArtifactBody(view, shown, artifact)}
  </div>`;
}

function renderEvidenceNotes({ evidence, droppedVideos }: ShownRecipe) {
  return html`${evidence.usedCuratedManifest && evidence.hiddenDiagnosticCount > 0
    ? html`<p class="note">
        Showing the files <code>evidence-manifest.json</code> names.
        ${evidence.hiddenDiagnosticCount} other file(s) are left out.
      </p>`
    : nothing}
  ${droppedVideos > 0
    ? html`<p class="warn">
        ${droppedVideos} video(s) in the manifest are ignored: the path is missing or not a video.
      </p>`
    : nothing}`;
}

export function renderRecipeFiles(view: RunRecipeEvidence, shown: ShownRecipe) {
  const { evidence, artifact } = shown;
  if (!evidence.allArtifacts.length && !shown.artifactMissing && !artifact)
    return renderIncludedRecipes(view, shown);
  const { node, mode } = view.selection;
  const files = evidence.effectiveArtifacts;
  const label =
    mode === 'node'
      ? `Evidence for ${node}`
      : evidence.usedCuratedManifest
        ? 'Curated PR evidence'
        : 'Evidence of this attempt';
  return html`${renderIncludedRecipes(view, shown)}
  ${renderSection(
    view,
    'files',
    label,
    () => html`
      <div class="row">
        ${node
          ? (['node', 'all'] as const).map(
              (value) =>
                html`<button
                  type="button"
                  class="small"
                  data-testid="run-recipe-mode-${value}"
                  aria-pressed=${mode === value}
                  @click=${() => view.pick({ mode: value })}
                >
                  ${value === 'node' ? 'This step' : 'Whole attempt'}
                </button>`,
            )
          : nothing}
      </div>
      ${renderEvidenceNotes(shown)} ${renderThumbnails(view, shown)} ${renderPreview(view, shown)}
      ${files.length
        ? html`<artifact-browser
            data-testid="run-recipe-files-list"
            .artifacts=${files}
            .treeOnly=${true}
            .alwaysShowToolbar=${true}
            .selectedPath=${artifact?.path ?? ''}
            .artifactHref=${(index: number) =>
              files[index] ? view.artifactUrl(files[index]) : '#'}
            @artifact-open=${(event: CustomEvent<{ index: number }>) => {
              const file = files[event.detail.index];
              if (file) view.pick({ artifact: file.path });
            }}
          ></artifact-browser>`
        : nothing}
    `,
  )}`;
}

/** Quality report, worker learnings, and the recipe itself as a graph or JSON. */
export function renderRecipeDefinition(view: RunRecipeEvidence, shown: ShownRecipe) {
  const { attempt, host, recipeJson } = shown;
  const warning = recipeJsonFallbackWarning({
    selectedRun: attempt,
    recipeHostRecipeJson: host.recipeJson,
    packageRunRecipeJson: recipeJson,
  });
  const missingRecipe =
    view.selection.recipe && !shown.included
      ? 'This attempt does not include the linked recipe. Showing its main recipe.'
      : null;
  return html`${[missingRecipe, shown.included ? null : warning, host.emptyRecipeMessage].map(
      (text) => (text ? html`<p class="warn">${text}</p>` : nothing),
    )}
    <div data-testid="run-recipe-definition">
      ${renderRecipeQualityCockpit({
        recipeJson,
        selectedNodeId: view.selection.node || null,
        onRecipeNodeSelect: (nodeId) => view.pick({ node: nodeId ?? '' }),
        recipeView: view.recipeView,
        onRecipeViewChange: (recipeView) => (view.recipeView = recipeView),
        recipeQualityArtifact: host.recipeQualityArtifact,
        qualityReport: host.qualityReport,
        qualityCollapsed: view.folded.has('quality'),
        onToggleQuality: () => view.toggle('quality'),
        recipeCollapsed: view.folded.has('recipe'),
        onToggleRecipe: () => view.toggle('recipe'),
        showLearnings: Boolean(host.workerLearnings),
        showRecipe: Boolean(recipeJson || host.emptyRecipeMessage),
        emptyRecipeMessage: host.emptyRecipeMessage ?? undefined,
        learningsContent: host.workerLearnings
          ? html`${gatewayMediaHtml(renderMarkdown(host.workerLearnings))}`
          : undefined,
      })}
    </div>`;
}
