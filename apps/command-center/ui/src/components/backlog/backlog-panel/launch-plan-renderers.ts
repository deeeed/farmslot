import { html, nothing } from 'lit';

import type { BacklogItem } from '@farmslot/protocol';

import { visibleReviewDispatchCatalog } from '../../../utils/runner-visible-models.js';
import type { DispatchConfigChangeDetail } from '../../shared/dispatch-config-editor.js';
import { renderPlanningBadge } from '../../shared/planning-badges.js';
import type { SlotSelectorChangeDetail } from '../../shared/slot-selector-modal.js';
import { backlogCandidateExecution } from '../backlog-panel-model.js';

import {
  itemForLaunchSelector,
  launchDraftForKey,
  launchSelectorProject,
  setLaunchCandidateSlots,
  setLaunchDraft,
  updateLaunchCandidate,
} from './draft-state.js';
import { renderVisibleModelsError } from './metadata-editor-renderer.js';
import {
  type BacklogPanelHost,
  defaultCandidate,
  type DraftLaunchCandidate,
  type DraftLaunchPlan,
  type DraftSlotPolicyKind,
  LAUNCH_CANDIDATE_CONTROLS,
  splitSlots,
} from './types.js';

export function renderLaunchSlotSelectorModal(host: BacklogPanelHost) {
  const selector = host._launchSlotSelector;
  if (!selector) return nothing;
  const item = itemForLaunchSelector(host, selector.key);
  const draft = launchDraftForKey(host, selector.key, item);
  const candidate = draft.candidates[selector.index];
  const selected = splitSlots(candidate?.slotsText ?? '');
  return html`<slot-selector-modal
    .open=${true}
    .slots=${host._slots}
    .selected=${selected}
    .filters=${host._globalFilters}
    .project=${launchSelectorProject(host, selector.key)}
    heading=${`Choose ${candidate?.role ?? 'launch'} candidate slots`}
    @slot-selector-change=${(event: CustomEvent<SlotSelectorChangeDetail>) =>
      setLaunchCandidateSlots(host, event)}
    @slot-selector-close=${() => {
      host._launchSlotSelector = null;
    }}
  ></slot-selector-modal>`;
}

export function renderLaunchCandidateRow(
  host: BacklogPanelHost,
  key: string,
  draft: DraftLaunchPlan,
  candidate: DraftLaunchCandidate,
  index: number,
  item?: BacklogItem,
) {
  const commandsReady = host._backlogQuery.ready;
  return html`<div class="launch-row" data-testid="backlog-launch-candidate">
    <div>
      <div class="field-label">${candidate.role}</div>
      ${renderPlanningBadge(candidate.id, candidate.role === 'baseline' ? 'positive' : 'default')}
    </div>
    <dispatch-config-editor
      .runner=${candidate.runner}
      .model=${candidate.model}
      .effort=${candidate.effort}
      .controls=${LAUNCH_CANDIDATE_CONTROLS}
      @dispatch-config-change=${(event: CustomEvent<DispatchConfigChangeDetail>) => {
        event.stopPropagation();
        const { runner, model, effort } = event.detail;
        if (!runner) return;
        updateLaunchCandidate(
          host,
          key,
          index,
          backlogCandidateExecution(
            candidate,
            { runner, model: model ?? null, effort: effort ?? null },
            visibleReviewDispatchCatalog(),
          ),
          item,
        );
      }}
    ></dispatch-config-editor>
    ${renderVisibleModelsError(host)}
    ${candidate.role === 'comparison'
      ? html`<label
          >Variant
          <input
            .value=${candidate.variant}
            @input=${(e: Event) =>
              updateLaunchCandidate(
                host,
                key,
                index,
                { variant: (e.target as HTMLInputElement).value },
                item,
              )}
          />
        </label>`
      : nothing}
    <label
      >Slot policy
      <select
        .value=${candidate.slotPolicyKind}
        @change=${(e: Event) =>
          updateLaunchCandidate(
            host,
            key,
            index,
            { slotPolicyKind: (e.target as HTMLSelectElement).value as DraftSlotPolicyKind },
            item,
          )}
      >
        <option value="exact">exact</option>
        <option value="pool">pool</option>
        <option value="spread">spread</option>
      </select>
    </label>
    <label class="wide"
      >Slot ids
      <input
        placeholder=${candidate.slotPolicyKind === 'exact'
          ? 'slot-a'
          : 'slot-a, slot-b (blank = all eligible for spread)'}
        .value=${candidate.slotsText}
        @input=${(e: Event) =>
          updateLaunchCandidate(
            host,
            key,
            index,
            { slotsText: (e.target as HTMLInputElement).value },
            item,
          )}
      />
    </label>
    <button
      class="secondary"
      type="button"
      ?disabled=${!commandsReady || !launchSelectorProject(host, key)}
      @click=${() => {
        host._launchSlotSelector = { key, index };
      }}
    >
      Choose
    </button>
    ${candidate.role === 'comparison'
      ? html`<button
          class="secondary"
          type="button"
          ?disabled=${!commandsReady ||
          draft.candidates.filter((row) => row.role === 'comparison').length <= 1}
          @click=${() =>
            setLaunchDraft(host, key, {
              ...draft,
              candidates: draft.candidates.filter((_, i) => i !== index),
            })}
        >
          Remove
        </button>`
      : nothing}
  </div>`;
}

export function renderLaunchPlanEditor(host: BacklogPanelHost, key: string, item?: BacklogItem) {
  const draft = launchDraftForKey(host, key, item);
  return html`<div class="launch-plan" data-testid="backlog-launch-plan-editor">
    <label>
      <span>Launch plan</span>
      <input
        type="checkbox"
        .checked=${draft.enabled}
        @change=${(e: Event) =>
          setLaunchDraft(host, key, {
            ...draft,
            enabled: (e.target as HTMLInputElement).checked,
          })}
      />
    </label>
    ${draft.enabled
      ? html`
          <div class="meta">
            One baseline plus comparison candidates. Slot policy uses existing dispatch queue
            constraints.
          </div>
          ${draft.candidates.map((candidate, index) =>
            renderLaunchCandidateRow(host, key, draft, candidate, index, item),
          )}
          <div class="actions">
            <button
              class="secondary"
              type="button"
              @click=${() =>
                setLaunchDraft(host, key, {
                  ...draft,
                  candidates: [
                    ...draft.candidates,
                    defaultCandidate('comparison', draft.candidates.length),
                  ],
                })}
            >
              Add comparison
            </button>
          </div>
        `
      : nothing}
  </div>`;
}

export function renderLaunchPlanSummary(item: BacklogItem) {
  if (!item.launchPlan) return nothing;
  const state = item.launchPlanState;
  return html`<div class="launch-plan" data-testid="backlog-launch-plan-summary">
    <div class="field-label">Launch plan</div>
    ${item.launchPlan.candidates.map((candidate) => {
      const projection = state?.candidates.find((row) => row.candidateId === candidate.id);
      return html`<div class="meta">
        ${renderPlanningBadge(
          candidate.role,
          candidate.role === 'baseline' ? 'positive' : 'default',
        )}
        ${renderPlanningBadge(candidate.variant ?? candidate.id)}
        ${candidate.runner ?? item.runner ?? 'runner?'} /
        ${candidate.model ?? item.model ?? 'model?'} · ${candidate.slotPolicy.kind}
        ${projection
          ? html` · ${renderPlanningBadge(projection.status)}
            ${projection.slotId ? renderPlanningBadge(projection.slotId, 'positive') : nothing}`
          : nothing}
      </div>`;
    })}
  </div>`;
}
