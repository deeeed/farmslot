import { html, nothing } from 'lit';

import {
  type FlowType,
  type ProfileFitSuggestion,
  resolveRunSlotId,
  type RunListRow,
  shortFamilyId,
} from '@farmslot/protocol';

import '../runs/run-pipeline-mini.js';

import {
  formatCreatedAt,
  resolveRunEngine,
  runDisplayColor,
  runDisplayLabel,
  runStatusColor,
} from '../runs/run-utils.js';
import { renderRunTitle } from '../shared/run-title.js';

import {
  comparePickerFamilyChipLabel,
  compareRunSearchText,
  familyRunsForComparePicker,
  summarizeComparePickerFamilyLane,
} from './dispatch-wizard-helpers.js';

export interface ReplayEntryPointRenderContext {
  flowType: FlowType | null;
  openEvals: () => void;
}

export function renderReplayEntryPoint(ctx: ReplayEntryPointRenderContext) {
  if (ctx.flowType !== 'fix-bug' && ctx.flowType !== 'dev') return nothing;
  return html`
    <div class="start-ref-panel">
      <div class="start-ref-head">
        <div>
          <div class="section-label">Replay / eval</div>
          <div class="start-ref-copy">
            To redispatch previous work from its original base commit, use #evals. It creates a
            Reference package plus artifact-only Candidate runs instead of a plain dispatch run.
          </div>
        </div>
        <button class="start-ref-clear" @click=${() => ctx.openEvals()}>Open #evals</button>
      </div>
      <div class="start-ref-steps">
        <span class="on">1. choose Reference prior run / PR / package</span>
        <span class="on">2. choose Candidate runner/model/template</span>
        <span class="on">3. run artifact-only and compare packages</span>
      </div>
      <div class="start-ref-help">
        Dispatch remains for new work. Replay comparison uses eval semantics so the original and
        rerun are isolated and comparable.
      </div>
    </div>
  `;
}

export interface CompareRunPickerModalContext {
  open: boolean;
  runs: readonly RunListRow[];
  pickerSearch: string;
  title: string;
  subtitle: string;
  emptyMessage: string;
  ready?: boolean;
  error?: string;
  savedAge?: string;
  retry?: () => void;
  onSelectRun: (run: RunListRow) => void;
  setPickerOpen: (open: boolean) => void;
  setPickerSearch: (value: string) => void;
}

export function renderCompareRunPickerModal(ctx: CompareRunPickerModalContext) {
  if (!ctx.open) return nothing;
  const query = ctx.pickerSearch.trim().toLowerCase();
  const filtered = query
    ? ctx.runs.filter((run) => compareRunSearchText(run).includes(query))
    : ctx.runs;
  return html`
    <div
      class="compare-modal-backdrop"
      tabindex="-1"
      role="dialog"
      aria-modal="true"
      aria-label=${ctx.title}
      @keydown=${(event: KeyboardEvent) => {
        if (event.key === 'Escape') {
          event.preventDefault();
          ctx.setPickerOpen(false);
        }
      }}
      @click=${() => ctx.setPickerOpen(false)}
    >
      <div class="compare-modal" @click=${(event: Event) => event.stopPropagation()}>
        <div class="compare-modal-head">
          <div>
            <div class="compare-modal-title">${ctx.title}</div>
            <div class="compare-modal-subtitle">${ctx.subtitle}</div>
          </div>
          <button class="compare-modal-close" @click=${() => ctx.setPickerOpen(false)}>×</button>
        </div>
        <input
          class="compare-modal-search"
          data-testid="dispatch-compare-run-search"
          placeholder="Search ticket, family, run id, lane, variant, runner, model, status, summary…"
          .value=${ctx.pickerSearch}
          @input=${(event: InputEvent) =>
            ctx.setPickerSearch((event.target as HTMLInputElement).value)}
        />
        <div class="compare-modal-status">
          <span
            class="compare-modal-status-text"
            title=${ctx.error ?? ctx.savedAge ?? ''}
            data-comparison-read-error=${ctx.error ?? nothing}
            data-comparison-saved-age=${ctx.savedAge ?? nothing}
          >
            ${ctx.error ??
            (ctx.savedAge
              ? `Saved runs, ${ctx.savedAge}. Selection waits for a current read.`
              : '')}
          </span>
          ${ctx.error
            ? html`<button class="compare-modal-retry" @click=${ctx.retry}>Retry</button>`
            : nothing}
        </div>
        <div class="compare-modal-list">
          ${filtered.length === 0
            ? html`<div class="compare-modal-empty">${ctx.emptyMessage}</div>`
            : filtered.map((run) => renderCompareRunPickerRow(ctx, run))}
        </div>
      </div>
    </div>
  `;
}

const MAX_FAMILY_CHIPS = 5;

function renderCompareRunPickerRow(ctx: CompareRunPickerModalContext, run: RunListRow) {
  const familyRuns = familyRunsForComparePicker(run, ctx.runs);
  const lane = summarizeComparePickerFamilyLane(run, familyRuns);
  const flowColor = runDisplayColor(run);
  const statusColor = runStatusColor(run.status);
  const slotId = resolveRunSlotId(run);
  const engine = resolveRunEngine(run);
  const visibleFamilyRuns = familyRuns.slice(0, MAX_FAMILY_CHIPS);
  const hiddenFamilyCount = Math.max(0, familyRuns.length - visibleFamilyRuns.length);
  return html`
    <div
      class="compare-run-item"
      data-testid="dispatch-compare-run-card"
      data-run-id=${run.id}
      role="button"
      aria-disabled=${ctx.ready === false ? 'true' : 'false'}
      tabindex=${ctx.ready === false ? '-1' : '0'}
      title="Use run ${run.id.slice(0, 8)} as the comparison baseline"
      @click=${() => {
        if (ctx.ready === false) return;
        ctx.onSelectRun(run);
        ctx.setPickerOpen(false);
      }}
      @keydown=${(event: KeyboardEvent) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          if (ctx.ready === false) return;
          ctx.onSelectRun(run);
          ctx.setPickerOpen(false);
        }
      }}
    >
      <div class="compare-run-badges">
        <span class="compare-run-badge" style="background:${flowColor}; color:#000"
          >${runDisplayLabel(run)}</span
        >
        <span
          class="compare-run-badge status"
          style="border-color:${statusColor}; color:${statusColor}"
          >${run.status}</span
        >
        <span class="compare-run-badge muted">${run.lane}</span>
        ${run.variant ? html`<span class="compare-run-badge muted">${run.variant}</span>` : nothing}
        <span class="compare-run-badge muted">${slotId ?? 'no slot'}</span>
        ${lane.activeCount > 0
          ? html`<span class="compare-run-badge status" style="border-color:#3b82f6; color:#3b82f6"
              >${lane.activeCount} active</span
            >`
          : nothing}
      </div>
      <div class="compare-run-title">${run.ticketOrPr}</div>
      ${run.summary && run.summary !== run.ticketOrPr
        ? html`${renderRunTitle(run, 'compare-run-summary')}`
        : nothing}
      <div class="compare-run-meta">
        run ${run.id.slice(0, 8)} · ${run.project} · ${engine.runner ?? '?'} /
        ${engine.model ?? '?'} · ${formatCreatedAt(run.createdAt)}
      </div>
      <div class="compare-run-family">${lane.headline}. ${lane.forkHint}</div>
      ${familyRuns.length > 1
        ? html`
            <div class="compare-run-family-chips">
              ${visibleFamilyRuns.map((member) => {
                const memberSlotId = resolveRunSlotId(member);
                return html`
                  <span
                    class="compare-run-family-chip ${member.id === run.id ? 'current' : ''}"
                    style="--chip-color:${runStatusColor(member.status)}"
                    title="${comparePickerFamilyChipLabel(
                      member,
                    )} · ${member.status} · slot ${memberSlotId ?? 'unknown'}"
                  >
                    <span class="compare-run-family-dot"></span>
                    ${comparePickerFamilyChipLabel(member)}
                  </span>
                `;
              })}
              ${hiddenFamilyCount > 0
                ? html`<span class="compare-run-badge muted">+${hiddenFamilyCount} more</span>`
                : nothing}
            </div>
          `
        : nothing}
      <div class="compare-run-pipeline">
        <run-pipeline-mini
          .run=${run}
          .steps=${run.steps ?? []}
          .flowType=${run.flowType}
        ></run-pipeline-mini>
      </div>
      <div class="compare-run-cta">Use as baseline →</div>
    </div>
  `;
}

export interface ActiveComparisonBannerRenderContext {
  comparisonFlow: boolean;
  comparisonLane: boolean;
  familyId: string;
  parentRunId: string;
  baselineLabel: string;
  variantPreview: string;
  variantInput: string;
  variantCollision: boolean;
  branchHint: string | null;
  pickerOpen: boolean;
  pickerSearch: string;
  pickerRuns: readonly RunListRow[];
  pickerLoading: boolean;
  pickerReady?: boolean;
  pickerError?: string;
  pickerSavedAge?: string;
  retryPicker?: () => void;
  openComparisonPicker: () => void;
  onSelectBaselineRun: (run: RunListRow) => void;
  setPickerOpen: (open: boolean) => void;
  setPickerSearch: (value: string) => void;
  exitComparisonMode: () => void;
  setVariantInput: (value: string) => void;
}

export function renderActiveComparisonBanner(ctx: ActiveComparisonBannerRenderContext) {
  if (!ctx.comparisonFlow && !ctx.comparisonLane) return nothing;
  const baselineSelected = Boolean(ctx.parentRunId || ctx.comparisonLane);
  const targetLabel =
    ctx.baselineLabel ||
    (ctx.parentRunId ? `run ${ctx.parentRunId.slice(0, 8)}` : shortFamilyId(ctx.familyId));
  return html`
    <div class="comparison-active-banner" data-testid="dispatch-comparison-banner">
      <div class="comparison-active-head">
        <div>
          <div class="comparison-active-title">
            ${baselineSelected ? `Comparing against ${targetLabel}` : 'Compare against a run'}
          </div>
          <div class="comparison-active-copy">
            ${baselineSelected
              ? 'Runs a second runner or model on the same ticket/branch side-by-side.'
              : 'Runs a second runner or model on the same ticket/branch side-by-side. Pick the baseline run first.'}
          </div>
        </div>
        <div class="comparison-active-actions">
          <button
            type="button"
            class="prior-runs-open"
            data-testid="dispatch-compare-picker-open"
            ?disabled=${ctx.pickerLoading}
            @click=${() => ctx.openComparisonPicker()}
          >
            ${ctx.pickerLoading
              ? 'Loading runs…'
              : baselineSelected
                ? 'Change baseline…'
                : 'Pick baseline run…'}
          </button>
          <button
            type="button"
            class="comparison-mode-exit"
            data-testid="dispatch-compare-exit"
            title="Return to normal dispatch"
            @click=${() => ctx.exitComparisonMode()}
          >
            Exit comparison
          </button>
        </div>
      </div>
      ${baselineSelected
        ? html`
            <div class="comparison-mode-meta">
              ${ctx.familyId
                ? html`<span
                    ><span class="cm-label">family</span> ${shortFamilyId(ctx.familyId)}</span
                  >`
                : nothing}
              ${ctx.parentRunId
                ? html`<span>
                    <span class="cm-label">baseline</span> ${ctx.parentRunId.slice(0, 8)}
                  </span>`
                : nothing}
              <span><span class="cm-label">variant</span> ${ctx.variantPreview || '(auto)'}</span>
              ${ctx.branchHint
                ? html`<span><span class="cm-label">branch</span> ${ctx.branchHint}</span>`
                : nothing}
            </div>
            <label class="comparison-variant-field">
              <span class="section-label">
                Variant label${ctx.variantCollision ? ' (must be unique within family)' : ''}
              </span>
              <input
                class="comparison-variant-input ${ctx.variantCollision ? 'collision' : ''}"
                data-testid="dispatch-comparison-variant"
                type="text"
                .value=${ctx.variantInput}
                @input=${(event: InputEvent) =>
                  ctx.setVariantInput((event.target as HTMLInputElement).value)}
                placeholder=${ctx.variantPreview || 'e.g. claude-sonnet-variant'}
              />
              ${ctx.variantCollision
                ? html`<div class="variant-input-hint">
                    Same runner+model collides with an existing sibling — pick a unique label so the
                    duplicate-run guard accepts this run.
                  </div>`
                : nothing}
            </label>
          `
        : nothing}
      ${renderCompareRunPickerModal({
        open: ctx.pickerOpen,
        runs: ctx.pickerRuns,
        pickerSearch: ctx.pickerSearch,
        title: 'Pick comparison baseline',
        subtitle: `${ctx.pickerRuns.length} recent run${ctx.pickerRuns.length === 1 ? '' : 's'}`,
        emptyMessage: 'No runs match this search.',
        ready: ctx.pickerReady,
        error: ctx.pickerError,
        savedAge: ctx.pickerSavedAge,
        retry: ctx.retryPicker,
        onSelectRun: ctx.onSelectBaselineRun,
        setPickerOpen: ctx.setPickerOpen,
        setPickerSearch: ctx.setPickerSearch,
      })}
    </div>
  `;
}

export interface ProfileFitBannerRenderContext {
  profileFit: ProfileFitSuggestion | null;
  prepareProfile: string;
  explicitSlot: boolean;
  applySuggestedPrepareProfile: (profile: string) => void;
}

export function renderProfileFitBanner(ctx: ProfileFitBannerRenderContext) {
  const suggestion = ctx.profileFit;
  if (!suggestion) return nothing;
  const suggestedProfile = suggestion.suggestedPrepareProfile;
  return html`
    <div class="profile-fit-banner">
      <div class="profile-fit-title">Prepare profile suggestion</div>
      <div class="profile-fit-copy">
        ${suggestion.rationale} Suggested profile:
        <strong>${suggestedProfile}</strong>
        ${suggestion.validationPlan?.length
          ? html` — validation plan: ${suggestion.validationPlan.length} step(s)`
          : nothing}
        ${suggestion.slotResourceBlocker
          ? html`<div class="profile-fit-blocker" data-testid="profile-fit-blocker">
              ${ctx.explicitSlot ? 'Selected' : 'Auto-picked'} slot is incompatible.
              ${suggestion.slotResourceBlocker}.
              ${ctx.explicitSlot
                ? 'Choose a compatible slot first.'
                : 'Applying the profile will search for a compatible slot.'}
            </div>`
          : nothing}
      </div>
      ${(ctx.explicitSlot && suggestion.slotResourceBlocker) ||
      ctx.prepareProfile === suggestedProfile
        ? nothing
        : html`
            <button
              class="profile-fit-apply"
              @click=${() => ctx.applySuggestedPrepareProfile(suggestedProfile)}
            >
              Use ${suggestedProfile}
            </button>
          `}
    </div>
  `;
}
