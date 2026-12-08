/**
 * One renderer for the acceptance-criteria panel (ADR-060 phase 5): the run's
 * ledger, a row per criterion, shared by every surface that shows a run's proof.
 *
 * The ledger belongs to the task directory, not to a step, so this is a panel
 * beside the progress block rather than markup under a step row. Styles follow the
 * child-unit block: scoped `ac-` classes so a host's own rules cannot collide,
 * and `data-testid` hooks so a CDP check can read verdicts off the DOM.
 *
 * Verdicts are the worker's claim, not the gateway's: this renders what the ledger
 * says and never recomputes a verdict from evidence. A run with no ledger may get
 * manifest links instead; those render as "evidence linked", never as a verdict.
 */
import { css, html, nothing, type TemplateResult, unsafeCSS } from 'lit';

import {
  createEvidenceReviewModel,
  type EvidenceReviewArtifact,
  type EvidenceReviewClaim,
  type EvidenceReviewClaimOffers,
  type EvidenceReviewJudgmentRow,
  type EvidenceReviewModel,
  formatEvidenceReviewVideoTime,
  runEvidenceView,
} from '@farmslot/adapter-sdk/evidence';
import type {
  AcceptanceCriterionRef,
  AcceptanceCriterionView,
  AcceptanceEvidenceLink,
  AcceptanceRegistration,
  AcceptanceStatusLedger,
  PriorFamilyProof,
  Run,
} from '@farmslot/protocol';
import {
  acceptanceClaimRows,
  acceptancePanelPresentation,
  acceptanceTimingCaption,
  untestableOverrideView,
} from '@farmslot/review-dispatch';

import '../shared/proof-step-details.js';

import { colors, fonts, radii, spacing } from '../../styles/theme-tokens.js';
import { viewDetails } from '../../utils/view-state.js';
import { gatewayMediaSrc } from '../shared/gateway-media-src.js';
import { reasonSheetStyles, renderReasonSheet } from '../shared/reason-sheet.js';

import {
  type AcceptanceClaimListActions,
  acceptanceClaimListStyles,
  renderAcceptanceClaimList,
} from './acceptance-claim-list.js';
import {
  priorFamilyProofStyles,
  renderEvidencePackageStatus,
  renderPriorFamilyProofNotice,
  shouldShowUnassessedAsNotRun,
} from './acceptance-panel-helpers.js';

export interface AcceptanceClaimOverrideEditor {
  claimId: string | null;
  reason: string;
  select: (id: string | null) => void;
  change: (reason: string) => void;
}

/** Evidence path shown in a row: the basename, with the full path as the tooltip. */
export function evidenceLabel(evidencePath: string): string {
  return evidencePath.split('/').pop() || evidencePath;
}

const AC_BORDER = '1px';
const AC_SUMMARY_HEIGHT = '44px';
const AC_SUMMARY_PADDING_Y = '4px';

export const acceptancePanelStyles = css`
  ${unsafeCSS(acceptanceClaimListStyles())}
  ${priorFamilyProofStyles}
  .ac-panel {
    margin: ${unsafeCSS(spacing.sm)} 0;
    border: ${unsafeCSS(AC_BORDER)} solid ${unsafeCSS(colors.bgCardHover)};
    border-radius: ${unsafeCSS(radii.sm)};
    background: ${unsafeCSS(colors.bgSurface)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
  }

  .ac-summary {
    display: flex;
    align-items: center;
    gap: ${unsafeCSS(spacing.sm)};
    min-height: ${unsafeCSS(AC_SUMMARY_HEIGHT)};
    padding: ${unsafeCSS(AC_SUMMARY_PADDING_Y)} ${unsafeCSS(spacing.md)};
    cursor: pointer;
    list-style: none;
    user-select: none;
  }
  .ac-summary::-webkit-details-marker {
    display: none;
  }
  .ac-warning-details > summary {
    min-height: 44px;
    display: flex;
    align-items: center;
    cursor: pointer;
  }
  .ac-summary:hover {
    background: ${unsafeCSS(colors.bgCardHover)};
  }

  .ac-caret {
    flex-shrink: 0;
    width: 8px;
    color: ${unsafeCSS(colors.textMuted)};
  }
  .ac-caret::before {
    content: '\\25B8';
  }
  details[open] > .ac-summary .ac-caret::before {
    content: '\\25BE';
  }

  .ac-label {
    color: ${unsafeCSS(colors.textPrimary)};
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.04em;
  }

  .ac-count {
    color: ${unsafeCSS(colors.textSecondary)};
    font-family: ${unsafeCSS(fonts.mono)};
  }

  .ac-rows {
    display: flex;
    flex-direction: column;
    gap: 2px;
    padding: 0 ${unsafeCSS(spacing.md)} ${unsafeCSS(spacing.sm)};
  }

  .ac-verdict {
    flex-shrink: 0;
    padding: 0 5px;
    border-radius: 999px;
    border: 1px solid ${unsafeCSS(colors.accent)};
    color: ${unsafeCSS(colors.accent)};
    font-weight: 600;
    text-transform: uppercase;
  }
  .ac-source {
    color: ${unsafeCSS(colors.textMuted)};
    font-style: italic;
  }
  .ac-meta {
    display: flex;
    flex-wrap: wrap;
    gap: ${unsafeCSS(spacing.sm)};
    padding-left: 3.2em;
    color: ${unsafeCSS(colors.textMuted)};
  }

  .ac-evidence {
    color: ${unsafeCSS(colors.accent)};
    text-decoration: none;
    font-family: ${unsafeCSS(fonts.mono)};
  }
  button.ac-evidence {
    background: transparent;
    border: 0;
    padding: 0;
    cursor: pointer;
    text-align: left;
    font-size: inherit;
  }
  .ac-evidence:hover {
    text-decoration: underline;
  }

  /* A read failure is louder than any verdict: the record itself is broken. */
  .ac-error {
    color: ${unsafeCSS(colors.statusFail)};
    font-family: ${unsafeCSS(fonts.mono)};
  }

  .ac-package {
    color: ${unsafeCSS(colors.textSecondary)};
    margin-top: ${unsafeCSS(spacing.sm)};
  }
  .ac-package-heading {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: ${unsafeCSS(spacing.sm)};
  }
  .ac-package[data-tone='error'] {
    color: ${unsafeCSS(colors.statusFail)};
  }
  .ac-package[data-tone='error'] .ac-verdict {
    border-color: currentColor;
    color: inherit;
  }
  .ac-package[data-status='Legacy'] .ac-verdict {
    color: inherit;
    border-color: currentColor;
  }
  .ac-package[data-status='Valid'] .ac-verdict {
    color: ${unsafeCSS(colors.statusOk)};
    border-color: currentColor;
  }
  .ac-package details > summary {
    cursor: pointer;
    margin-top: 4px;
  }

  .ac-note {
    padding-left: 3.2em;
    color: ${unsafeCSS(colors.textSecondary)};
  }

  .ac-more-actions {
    padding-left: 3.2em;
    color: ${unsafeCSS(colors.textMuted)};
  }
  .ac-more-actions > summary {
    min-height: 44px;
    display: flex;
    align-items: center;
    cursor: pointer;
  }
  .ac-more-actions > .ac-meta,
  .ac-more-actions > .ac-note {
    padding-left: 0;
  }
  .ac-checks {
    list-style: none;
    margin: 0 0 ${unsafeCSS(spacing.sm)};
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: ${unsafeCSS(spacing.sm)};
  }
  .ac-check {
    display: grid;
    grid-template-columns: 4.5em minmax(0, 1fr) auto;
    column-gap: ${unsafeCSS(spacing.sm)};
    align-items: baseline;
  }
  .ac-check-status {
    font-family: ${unsafeCSS(fonts.mono)};
    color: ${unsafeCSS(colors.textMuted)};
  }
  .ac-check-status[data-ok='true'] {
    color: ${unsafeCSS(colors.statusOk)};
  }
  .ac-check-status[data-ok='false'] {
    color: ${unsafeCSS(colors.statusFail)};
  }
  .ac-check-intent {
    color: ${unsafeCSS(colors.textSecondary)};
  }
  .ac-check-node {
    color: ${unsafeCSS(colors.textMuted)};
  }
  .ac-step-groups {
    display: flex;
    flex-direction: column;
    padding-left: 3.2em;
  }
  .ac-step-group > summary {
    display: flex;
    align-items: center;
    gap: ${unsafeCSS(spacing.sm)};
    min-height: 44px;
    cursor: pointer;
  }
  .ac-step-group-label {
    color: ${unsafeCSS(colors.textPrimary)};
    font-weight: 600;
  }
  .ac-step-group-count {
    color: ${unsafeCSS(colors.textMuted)};
  }
  button.ac-proof-step {
    width: 100%;
    padding: 4px 0;
    font: inherit;
    text-align: left;
    background: transparent;
    border: 0;
    cursor: pointer;
  }
  button.ac-proof-step:hover .ac-check-intent {
    color: ${unsafeCSS(colors.accent)};
  }
  .ac-override {
    margin-top: ${unsafeCSS(spacing.sm)};
  }
  ${unsafeCSS(reasonSheetStyles())}
`;

/** A click on one of a criterion's evidence files: which criterion, its files in order, and which one. */
export interface AcceptanceEvidenceOpen {
  evidenceModel?: EvidenceReviewModel;
  criterion: AcceptanceCriterionView;
  evidence: readonly string[];
  index: number;
  /** Trace index to seek directly to when opening a timed video clip. */
  initialTraceIndex?: number;
  initialTracePhase?: 'start' | 'end';
}

/** A plain left click; modified and middle clicks keep the browser's own new-tab behaviour. */
export function isPlainClick(event: MouseEvent): boolean {
  return event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey;
}

export interface AcceptanceEvidenceRow {
  view: EvidenceReviewClaim;
  /** The manifest link, only for a run with no ledger. */
  link?: AcceptanceEvidenceLink;
  /** The files the row lists, in order: the ledger's, else the manifest link's. */
  evidence: string[];
}

/**
 * The panel's rows with the evidence each one lists. Run detail resolves an
 * acceptance evidence link from the same rows, so a reload reopens exactly the
 * files the panel showed.
 */
export function acceptanceEvidenceRows(
  ledger: AcceptanceStatusLedger,
  criteria: ReadonlyArray<AcceptanceCriterionRef> = ledger.criteria,
  evidenceLinks: ReadonlyArray<AcceptanceEvidenceLink> = [],
  model = createEvidenceReviewModel({
    ledger,
    criteria,
    evidenceLinks: ledger.criteria.length ? [] : evidenceLinks,
  }),
): AcceptanceEvidenceRow[] {
  // The gateway sends links only without a ledger; a ledger still wins here.
  const links = ledger.criteria.length === 0 ? evidenceLinks : [];
  const linkById = new Map(links.map((link) => [link.id, link]));
  return model.claims.map((view) => {
    const link = linkById.get(view.id);
    return {
      view,
      ...(link ? { link } : {}),
      evidence: view.evidence.map((file) => file.artifactPath),
    };
  });
}

/** A run's acceptance data as run detail holds it; null means none or not loaded. */
export interface RunAcceptanceData {
  run?: Pick<Run, 'acceptanceRegistration' | 'flowType' | 'decisions' | 'engineState'> | null;
  evidenceModel?: EvidenceReviewModel | null;
  acceptanceStatus?: AcceptanceStatusLedger | null;
  acceptanceCriteria?: AcceptanceCriterionRef[] | null;
  acceptanceStatusError?: string | null;
  acceptanceEvidenceLinks?: AcceptanceEvidenceLink[] | null;
  acceptanceEvidenceLinksError?: string | null;
  priorFamilyProof?: PriorFamilyProof | null;
}

export interface AcceptancePanelInputs {
  registration?: AcceptanceRegistration;
  evidenceModel?: EvidenceReviewModel;
  ledger: AcceptanceStatusLedger;
  criteria?: ReadonlyArray<AcceptanceCriterionRef>;
  error?: string;
  evidenceLinks?: ReadonlyArray<AcceptanceEvidenceLink>;
  evidenceLinksError?: string;
  priorFamilyProof?: PriorFamilyProof;
  unassessedAsNotRun?: boolean;
}

/**
 * The panel's ledger and inputs from a run's acceptance data, or null when the
 * panel is hidden. The run page renders from this, and run detail resolves an
 * acceptance evidence link from it, so both read the same rows.
 */
export function acceptancePanelInputs(data: RunAcceptanceData): AcceptancePanelInputs | null {
  const registration = data.run?.acceptanceRegistration;
  if (
    !data.evidenceModel?.claims.length &&
    !data.acceptanceStatus &&
    !data.acceptanceCriteria?.length &&
    !data.acceptanceStatusError &&
    !registration
  ) {
    return null;
  }
  const unassessedAsNotRun = shouldShowUnassessedAsNotRun(data);
  return {
    ...(registration
      ? { registration, criteria: [...registration.original, ...registration.derived] }
      : {}),
    ledger: data.acceptanceStatus ?? { schemaVersion: 1, criteria: [] },
    ...(data.evidenceModel ? { evidenceModel: data.evidenceModel } : {}),
    ...(!registration && data.acceptanceCriteria?.length
      ? { criteria: data.acceptanceCriteria }
      : {}),
    ...(data.acceptanceStatusError ? { error: data.acceptanceStatusError } : {}),
    ...(data.acceptanceEvidenceLinks?.length
      ? { evidenceLinks: data.acceptanceEvidenceLinks }
      : {}),
    ...(data.acceptanceEvidenceLinksError
      ? { evidenceLinksError: data.acceptanceEvidenceLinksError }
      : {}),
    ...(data.priorFamilyProof ? { priorFamilyProof: data.priorFamilyProof } : {}),
    ...(unassessedAsNotRun ? { unassessedAsNotRun: true } : {}),
  };
}

/** The rows the run page's panel shows, each with its evidence; empty when it is hidden. */
export function runAcceptanceEvidenceRows(data: RunAcceptanceData): AcceptanceEvidenceRow[] {
  const inputs = acceptancePanelInputs(data);
  return inputs
    ? acceptanceEvidenceRows(
        inputs.ledger,
        inputs.criteria,
        inputs.evidenceLinks,
        inputs.evidenceModel,
      )
    : [];
}

/** Each shown criterion with its evidence files: what an acceptance evidence link resolves against. */
export function runAcceptanceCriterionEvidence(
  data: RunAcceptanceData,
): Array<AcceptanceCriterionRef & { evidence: string[] }> {
  return runAcceptanceEvidenceRows(data).map(({ view, evidence }) => ({
    id: view.id,
    text: view.text,
    evidence,
  }));
}

const MAX_INLINE_PROOF_THUMBNAILS = 2;

function isRenderableImageUrl(url: string): boolean {
  return Boolean(url) && !url.startsWith('#');
}

/** An occurrence that `_openRecipeProof` can actually open (has an artifact or video cue). */
function claimOpenableOccurrence(
  row: AcceptanceEvidenceRow,
  model: EvidenceReviewModel,
): EvidenceReviewClaim['occurrences'][number] | undefined {
  if (model.errors.length || !row.view.occurrences.length) return undefined;
  const openable = (occ: EvidenceReviewClaim['occurrences'][number]) =>
    occ.artifacts.length > 0 || Boolean(model.occurrenceCue(occ.traceIndex));
  return (
    row.view.occurrences.find((occ) => occ.ok && openable(occ)) ??
    row.view.occurrences.find(openable)
  );
}

/** First recorded assertion occurrence for inline inspection when no media/artifact exists. */
function claimAssertionOccurrence(
  row: AcceptanceEvidenceRow,
  model: EvidenceReviewModel,
): EvidenceReviewClaim['occurrences'][number] | undefined {
  if (model.errors.length || !row.view.occurrences.length) return undefined;
  return row.view.occurrences.find((occ) => occ.ok) ?? row.view.occurrences[0];
}

function claimInlineScreenshots(
  row: AcceptanceEvidenceRow,
  model: EvidenceReviewModel,
  display: ReturnType<EvidenceReviewModel['claimDisplay']>,
  focusPath: string | undefined,
): EvidenceReviewArtifact[] {
  const candidates: EvidenceReviewArtifact[] = focusPath
    ? [
        ...display.selected.filter((file) => file.mediaType === 'image'),
        ...display.raw.filter((file) => file.mediaType === 'image'),
        ...row.view.evidence.filter((file) => file.mediaType === 'image'),
      ]
    : [];
  if (!model.errors.length && model.currentOccurrences.length) {
    for (const occ of row.view.occurrences) {
      for (const file of occ.artifacts) {
        if (file.mediaType === 'image') candidates.push(file);
      }
    }
  }
  const seen = new Set<string>();
  return candidates.filter((file) => {
    if (seen.has(file.artifactPath)) return false;
    seen.add(file.artifactPath);
    return true;
  });
}

function openClaimFile(
  row: AcceptanceEvidenceRow,
  model: EvidenceReviewModel,
  artifactPath: string,
  openEvidence: (open: AcceptanceEvidenceOpen) => void,
  seek?: { traceIndex: number; phase?: 'start' | 'end' },
): void {
  if (!model.selectClaim(row.view.id, artifactPath)) model.selectClaim(row.view.id);
  const existingIndex = row.evidence.indexOf(artifactPath);
  const evidence = existingIndex >= 0 ? row.evidence : [artifactPath, ...row.evidence];
  openEvidence({
    criterion: row.view,
    evidence,
    index: existingIndex >= 0 ? existingIndex : 0,
    evidenceModel: model,
    ...(seek
      ? { initialTraceIndex: seek.traceIndex, initialTracePhase: seek.phase ?? 'start' }
      : {}),
  });
}

function renderRowDetails(
  row: AcceptanceEvidenceRow,
  model: EvidenceReviewModel,
  display: ReturnType<EvidenceReviewModel['claimDisplay']>,
  evidenceHref?: (evidencePath: string) => string,
  openEvidence?: (open: AcceptanceEvidenceOpen) => void,
  markUntestable?: (id: string, reason: string) => void,
  editor?: AcceptanceClaimOverrideEditor,
): TemplateResult {
  const { view } = row;
  const criterion = view.status;
  // A registered criterion with no verdict yet is a row, not an absence: the panel
  // must show what still has to be judged, and must not imply a verdict.
  const recipeNodes = criterion?.recipeNodes ?? [];
  const renderFiles = (files: typeof display.selected) =>
    html` <div class="ac-meta">
      ${files.map(({ artifactPath: evidencePath }) =>
        evidenceHref
          ? html`<a
              class="ac-evidence"
              data-testid="acceptance-evidence"
              href=${evidenceHref(evidencePath)}
              title=${evidencePath}
              target="_blank"
              rel="noreferrer"
              @click=${(event: MouseEvent) => {
                if (!openEvidence || !isPlainClick(event)) return;
                event.preventDefault();
                openClaimFile(row, model, evidencePath, openEvidence);
              }}
              >${evidenceLabel(evidencePath)}</a
            >`
          : html`<span class="ac-evidence" title=${evidencePath}
              >${evidenceLabel(evidencePath)}</span
            >`,
      )}
    </div>`;
  return html`
    <details class="ac-more-actions">
      <summary>More</summary>
      ${display.clip && !model?.errors.length && openEvidence
        ? html`<button
            class="ac-evidence"
            data-testid="acceptance-clip"
            @click=${() => {
              const clip = display.clip!;
              openClaimFile(row, model, model.artifactPath(clip.videoPath), openEvidence, {
                traceIndex: clip.traceIndex,
                phase: 'start',
              });
            }}
          >
            Play proof
          </button>`
        : nothing}
      ${display.selected.length ? renderFiles(display.selected) : nothing}
      ${display.raw.length
        ? html`<details class="ac-meta" data-testid="acceptance-raw-artifacts">
            <summary>raw artifacts (${display.raw.length})</summary>
            ${renderFiles(display.raw)}
          </details>`
        : nothing}
      ${recipeNodes.length || view.occurrences.length
        ? html`<ul class="ac-checks" data-testid="acceptance-check-details">
            ${view.occurrences.map(
              (occurrence) =>
                html`<li class="ac-check">
                  <span class="ac-check-status" data-ok=${String(occurrence.ok)}
                    >${occurrence.ok ? 'pass' : 'fail'}</span
                  >
                  <span class="ac-check-intent">${occurrence.intent}</span>
                  <proof-step-details
                    .step=${occurrence}
                    heading=${`${view.id} · ${occurrence.nodeId}`}
                  ></proof-step-details>
                </li>`,
            )}
            ${recipeNodes
              .filter((node) => !view.occurrences.some((occurrence) => occurrence.nodeId === node))
              .map(
                (node) =>
                  html`<li class="ac-check">
                    <span class="ac-check-status">not run</span>
                    <code class="ac-check-node">${node}</code>
                  </li>`,
              )}
          </ul>`
        : nothing}
      ${view.timing && view.timing !== 'measured'
        ? html`<div class="ac-note">${acceptanceTimingCaption(view.timing)}</div>`
        : nothing}
      ${criterion?.note ? html`<div class="ac-note">${criterion.note}</div>` : nothing}
      ${criterion?.engineVerdict
        ? html`<div class="ac-note">Engine verdict: ${criterion.engineVerdict}</div>`
        : nothing}
      ${markUntestable &&
      !(criterion?.proofMode === 'review' && criterion.verdict === 'proven') &&
      model?.claimOverrideCandidate(view.id)
        ? html`<div class="ac-override">
            ${renderUntestableOverride(view.id, editor, markUntestable)}
          </div>`
        : nothing}
    </details>
  `;
}

/**
 * Skip a criterion: the untestable override (ADR-062 Amendment 4) with its required
 * reason, one action that opens the shared reason sheet. Copy and rule are shared with
 * Companion; the gate's blocker list opens the same sheet.
 */
export function renderUntestableOverride(
  claimId: string,
  editor: AcceptanceClaimOverrideEditor | undefined,
  markUntestable: (claimId: string, reason: string) => void,
) {
  const open = editor?.claimId === claimId;
  const view = untestableOverrideView(claimId, open ? editor.reason : '');
  if (!open)
    return html`<button
      type="button"
      class="gate-secondary"
      data-testid="claim-override-open"
      @click=${() => editor?.select(claimId)}
    >
      ${view.action}
    </button>`;
  return renderReasonSheet({
    title: view.title,
    hint: view.hint,
    label: view.reasonLabel,
    placeholder: view.placeholder,
    value: editor.reason,
    confirmLabel: view.confirm,
    cancelLabel: view.cancel,
    canConfirm: view.canConfirm,
    testId: 'claim-override',
    change: (reason) => editor.change(reason),
    confirm: () => markUntestable(claimId, editor.reason),
    cancel: () => editor.select(null),
  });
}

/**
 * Render the ledger panel. `evidenceHref` turns a task-dir relative evidence path
 * into a link the host can serve; without it the paths render as plain text, which
 * is what a surface with no artifact endpoint should show. `openEvidence` lets the
 * host show a clicked file in its own viewer instead of a new browser window.
 */
export function renderAcceptancePanel(
  ledger: AcceptanceStatusLedger,
  options: {
    expanded?: boolean;
    /** The parent owns the only collapsible heading. */
    embedded?: boolean;
    criterionDrafts?: import('@farmslot/review-dispatch').CriterionDraft[];
    attestationReason?: string;
    registration?: AcceptanceRegistration;
    evidenceModel?: EvidenceReviewModel;
    judgments?: AcceptanceClaimListActions & { rows: readonly EvidenceReviewJudgmentRow[] };
    markUntestable?: (id: string, reason: string) => void;
    overrideEditor?: AcceptanceClaimOverrideEditor;
    showOccurrences?: boolean;
    openOccurrence?: (traceIndex: number) => void;
    evidenceHref?: (evidencePath: string) => string;
    openEvidence?: (open: AcceptanceEvidenceOpen) => void;
    /** Registered criteria, so an unjudged one still gets a row. */
    criteria?: ReadonlyArray<AcceptanceCriterionRef>;
    /** Why the ledger could not be read; shown instead of an empty panel. */
    error?: string | null;
    /** Manifest links for a run with no ledger; labelled as such, never a verdict. */
    evidenceLinks?: ReadonlyArray<AcceptanceEvidenceLink>;
    /** Why the manifest behind the fallback could not be read; shown muted. */
    evidenceLinksError?: string | null;
    /** Read-only family proof hint when strict publish-gate inheritance does not qualify. */
    priorFamilyProof?: PriorFamilyProof | null;
    /** Render unassessed (`status === null`) rows as calm `Not run` instead of red `✕ Not proven`. */
    unassessedAsNotRun?: boolean;
  } = {},
): TemplateResult | typeof nothing {
  const model =
    options.evidenceModel ??
    createEvidenceReviewModel({
      ledger,
      criteria: options.criteria,
      evidenceLinks: ledger.criteria.length ? [] : options.evidenceLinks,
    });
  const rows = acceptanceEvidenceRows(
    ledger,
    options.criteria ?? ledger.criteria,
    options.evidenceLinks,
    model,
  );
  if (
    rows.length === 0 &&
    !options.error &&
    !options.registration &&
    !model?.packageStatus &&
    !(options.showOccurrences && model?.occurrences.length)
  )
    return nothing;
  const view = acceptancePanelPresentation(
    ledger,
    options.criteria ?? ledger.criteria,
    model,
    options.registration,
  );
  const linked = rows.filter((row) => row.link).length;
  const hasAcceptance = rows.length > 0;
  // Like the links, a manifest read error only matters while there is no ledger.
  const linksError = ledger.criteria.length === 0 ? options.evidenceLinksError : null;
  const rowById = new Map(rows.map((row) => [row.view.id, row]));
  const displayCache = new Map<string, ReturnType<EvidenceReviewModel['claimDisplay']>>();
  const getDisplay = (id: string) => {
    let display = displayCache.get(id);
    if (!display) {
      display = model.claimDisplay(id);
      displayCache.set(id, display);
    }
    return display;
  };
  const focusPathCache = new Map<string, string | undefined>();
  const getFocusPath = (id: string) => {
    if (!focusPathCache.has(id)) focusPathCache.set(id, model.claimFocusPath(id));
    return focusPathCache.get(id);
  };
  const body = html`
    ${view.registration?.pending.map(
      (message) =>
        html`<p class="ac-note" data-testid="acceptance-registration-pending">${message}</p>`,
    )}
    ${view.registration?.exclusions.length
      ? html`<details class="ac-note" data-testid="acceptance-exclusions">
          <summary>Excluded sources (${view.registration.exclusions.length})</summary>
          ${view.registration.exclusions.map(
            (source) =>
              html`<p data-source-id=${source.sourceId}>
                ${source.url
                  ? html`<a href=${source.url} target="_blank" rel="noopener noreferrer"
                      >${source.label}</a
                    >`
                  : source.label}:
                ${source.reason}
              </p>`,
          )}
        </details>`
      : nothing}
    <div class="ac-rows">
      ${options.error
        ? html`<div class="ac-error" data-testid="acceptance-error">
            ledger unreadable: ${options.error}
          </div>`
        : nothing}
      ${linksError
        ? html`<div class="ac-note ac-source" data-testid="acceptance-evidence-error">
            evidence manifest unreadable: ${linksError}
          </div>`
        : nothing}
      ${renderPriorFamilyProofNotice(
        options.priorFamilyProof,
        hasAcceptance && model.summary.proven >= model.summary.total,
      )}
      ${renderAcceptanceClaimList(
        acceptanceClaimRows({
          criterionDrafts: options.criterionDrafts,
          attestationReason: options.attestationReason,
          criteria: options.criteria,
          ledger,
          registration: options.registration,
          claims: rows.map(({ view, link }) => ({ ...view, evidenceLinked: Boolean(link) })),
          judgmentRows: options.judgments?.rows ?? model.judgmentRows(null),
          pendingVisualClaimIds: model.pendingVisualClaimIds,
          recording: model.recording,
          unassessedAsNotRun:
            options.unassessedAsNotRun ?? model.packageStatus?.status === 'Not run',
        }),
        {
          ...options.judgments,
          canFocus: options.judgments?.focusClaim
            ? undefined
            : (id) => {
                if (getFocusPath(id)) return true;
                if (!options.openOccurrence) return false;
                const row = rowById.get(id);
                return Boolean(row && claimOpenableOccurrence(row, model));
              },
          focusClaim:
            options.judgments?.focusClaim ??
            (options.openEvidence || options.openOccurrence
              ? (id) => {
                  const row = rowById.get(id);
                  if (!row) return;
                  const focusPath = getFocusPath(id);
                  if (focusPath && options.openEvidence) {
                    const display = getDisplay(id);
                    const clip = !model.errors.length ? display.clip : null;
                    const clipPath = clip ? model.artifactPath(clip.videoPath) : undefined;
                    openClaimFile(
                      row,
                      model,
                      focusPath,
                      options.openEvidence,
                      clip && clipPath === focusPath
                        ? { traceIndex: clip.traceIndex, phase: 'start' }
                        : undefined,
                    );
                    return;
                  }
                  const occurrence = claimOpenableOccurrence(row, model);
                  if (occurrence && options.openOccurrence) {
                    options.openOccurrence(occurrence.traceIndex);
                  }
                }
              : undefined),
          focusLabel: (id) => {
            const row = rowById.get(id);
            if (!row) return undefined;
            const display = getDisplay(id);
            const clip = !model.errors.length ? display.clip : null;
            const clipPath = clip ? model.artifactPath(clip.videoPath) : undefined;
            const focusPath = getFocusPath(id);
            if (
              clip &&
              (options.judgments?.focusClaim ||
                !focusPath ||
                (options.openEvidence && focusPath === clipPath) ||
                (!options.openEvidence && !options.openOccurrence && focusPath === clipPath))
            ) {
              const time = formatEvidenceReviewVideoTime(clip.startMs / 1000, false);
              return html`<span class="ac-proof-play" aria-hidden="true">▶</span
                >${`Watch proof · ${time}`}`;
            }
            if (
              !options.judgments?.focusClaim &&
              (!focusPath || !options.openEvidence) &&
              options.openOccurrence &&
              claimOpenableOccurrence(row, model)
            ) {
              const count = row.view.occurrences.length;
              return count === 1 ? 'View proof step' : `View ${count} proof steps`;
            }
            return undefined;
          },
          inlineProof: (id) => {
            const row = rowById.get(id);
            if (!row) return nothing;
            const display = getDisplay(id);
            const clip = !model.errors.length ? display.clip : null;
            const clipPath = clip ? model.artifactPath(clip.videoPath) : undefined;
            const focusPath = getFocusPath(id);
            const showExtraClipButton = Boolean(
              !options.judgments?.focusClaim &&
              clip &&
              clipPath &&
              focusPath &&
              focusPath !== clipPath &&
              options.openEvidence,
            );
            const screenshots = claimInlineScreenshots(row, model, display, focusPath);
            const visibleShots: Array<{ shot: EvidenceReviewArtifact; url: string }> = [];
            let resolvedIndex = 0;
            if (options.evidenceHref) {
              for (; resolvedIndex < screenshots.length; resolvedIndex++) {
                const shot = screenshots[resolvedIndex]!;
                const url = options.evidenceHref(shot.artifactPath);
                if (!isRenderableImageUrl(url)) continue;
                visibleShots.push({ shot, url });
                if (visibleShots.length >= MAX_INLINE_PROOF_THUMBNAILS) {
                  resolvedIndex += 1;
                  break;
                }
              }
            }
            const extraCount = visibleShots.length > 0 ? screenshots.length - resolvedIndex : 0;
            const hasDirectFocus = Boolean(
              focusPath || (options.openOccurrence && claimOpenableOccurrence(row, model)),
            );
            const assertion = !hasDirectFocus ? claimAssertionOccurrence(row, model) : undefined;
            if (!visibleShots.length && !showExtraClipButton && !assertion) return nothing;
            const assertionCount = row.view.occurrences.length;
            return html`
              ${visibleShots.map(({ shot, url }) => {
                const label = evidenceLabel(shot.artifactPath);
                const thumb = html`<img
                    class="ac-proof-thumb-img"
                    src=${gatewayMediaSrc(url)}
                    alt=${`${row.view.id} proof: ${label}`}
                    loading="lazy"
                  /><span class="ac-proof-thumb-label">${label}</span>`;
                return options.openEvidence
                  ? html`<button
                      type="button"
                      class="ac-proof-thumb"
                      data-testid="acceptance-proof-thumb"
                      data-artifact-path=${shot.artifactPath}
                      title=${`Open screenshot proof: ${shot.artifactPath}`}
                      @click=${() =>
                        openClaimFile(row, model, shot.artifactPath, options.openEvidence!)}
                    >
                      ${thumb}
                    </button>`
                  : html`<span
                      class="ac-proof-thumb ac-proof-thumb-static"
                      data-testid="acceptance-proof-thumb"
                      data-artifact-path=${shot.artifactPath}
                      title=${shot.artifactPath}
                      >${thumb}</span
                    >`;
              })}
              ${extraCount > 0
                ? html`<span class="ac-proof-more">+${extraCount} more</span>`
                : nothing}
              ${showExtraClipButton && clip && clipPath
                ? html`<button
                    type="button"
                    class="ac-proof-clip-btn"
                    data-testid="acceptance-proof-clip"
                    @click=${() =>
                      openClaimFile(row, model, clipPath, options.openEvidence!, {
                        traceIndex: clip.traceIndex,
                        phase: 'start',
                      })}
                  >
                    <span class="ac-proof-play" aria-hidden="true">▶</span
                    >${`Watch proof · ${formatEvidenceReviewVideoTime(clip.startMs / 1000, false)}`}
                  </button>`
                : nothing}
              ${assertion
                ? html`<span class="ac-proof-check" data-testid="acceptance-proof-check">
                    <span class="ac-proof-check-intent">${assertion.intent}</span>
                    <proof-step-details
                      .step=${assertion}
                      heading=${`${row.view.id} · ${assertion.nodeId}`}
                      label=${assertionCount === 1
                        ? 'View proof step'
                        : `View proof step (1/${assertionCount})`}
                    ></proof-step-details>
                  </span>`
                : nothing}
            `;
          },
          details: (id) => {
            const row = rowById.get(id);
            const offers: EvidenceReviewClaimOffers = {
              playable: Boolean(options.openEvidence),
              overridable: Boolean(options.markUntestable),
            };
            return row && model.claimHasDetails(id, offers)
              ? renderRowDetails(
                  row,
                  model,
                  getDisplay(id),
                  options.evidenceHref,
                  options.openEvidence,
                  options.markUntestable,
                  options.overrideEditor,
                )
              : nothing;
          },
        },
      )}
      ${renderEvidencePackageStatus(model.packageStatus)}
      ${model.displayWarnings.length
        ? html`<details
            class="ac-note ac-warning-details"
            data-testid="acceptance-warning-details"
            ${viewDetails('acceptance-warnings')}
          >
            <summary>Evidence details (${model.displayWarnings.length})</summary>
            ${model.displayWarnings.map((warning) => html`<p>${warning}</p>`)}
          </details>`
        : nothing}
      ${options.showOccurrences && model?.currentOccurrences.length
        ? html`<div class="ac-step-groups" data-testid="recipe-proof-steps">
            ${runEvidenceView(model).stepGroups.map(
              (group) =>
                html`<details
                  class="ac-step-group"
                  ?open=${group.failed > 0}
                  ${viewDetails(`proof-group:${group.label}`, group.failed > 0)}
                >
                  <summary>
                    <span class="ac-step-group-label">${group.label}</span>
                    <span class="ac-step-group-count">${group.steps.length} steps</span>
                    <span class="ac-check-status" data-ok=${String(group.failed === 0)}
                      >${group.failed ? `${group.failed} failed` : 'pass'}</span
                    >
                  </summary>
                  <ul class="ac-checks">
                    ${group.steps.map(
                      (occurrence) =>
                        html`<li>
                          <button
                            class="ac-check ac-proof-step"
                            data-testid="recipe-proof-step"
                            data-trace-index=${occurrence.traceIndex}
                            @click=${() => options.openOccurrence?.(occurrence.traceIndex)}
                          >
                            <span class="ac-check-status" data-ok=${String(occurrence.ok)}
                              >${occurrence.ok ? 'pass' : 'fail'}</span
                            >
                            <span class="ac-check-intent">${occurrence.intent}</span>
                            <code class="ac-check-node">${occurrence.nodeId}</code>
                          </button>
                        </li>`,
                    )}
                  </ul>
                </details>`,
            )}
          </div>`
        : nothing}
    </div>
  `;
  if (options.embedded) return html`<div data-testid="acceptance-panel">${body}</div>`;
  const defaultOpen = Boolean(
    options.expanded ||
    view.defaultOpen ||
    options.error ||
    model?.errors.length ||
    model?.claims.some((claim) => claim.kind === 'qa-case'),
  );
  return html`
    <details
      class="ac-panel"
      data-testid="acceptance-panel"
      ?data-proof-steps=${Boolean(options.showOccurrences)}
      ?open=${defaultOpen}
      ${viewDetails('run-acceptance', defaultOpen)}
    >
      <summary class="ac-summary">
        <span class="ac-caret"></span>
        <span class="ac-label">${hasAcceptance ? 'Acceptance criteria' : 'Evidence'}</span>
        ${hasAcceptance
          ? html`<span class="ac-count" data-testid="acceptance-counts" title=${view.countsTooltip}
              >${view.counts}${linked > 0 ? ` · ${linked} evidence linked` : ''}</span
            >`
          : nothing}
        ${linked > 0
          ? html`<span
              class="ac-source"
              data-testid="acceptance-source"
              title="No acceptance ledger: rows show which criteria artifacts/evidence-manifest.json covers. Not a verdict."
              >from evidence manifest, not verdicts</span
            >`
          : nothing}
      </summary>
      ${body}
    </details>
  `;
}
