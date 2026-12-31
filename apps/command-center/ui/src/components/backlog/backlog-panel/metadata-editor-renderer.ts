import { html, nothing } from 'lit';

import '../../shared/voice-field.js';

import { renderPlanningBadge } from '../../shared/planning-badges.js';
import { renderChoiceButtons } from '../../shared/planning-choice-buttons.js';

import { getAvailableProjects } from './query-selectors.js';
import {
  AUTO_DISPATCH_TOOLTIP,
  type BacklogMetadataDraft,
  type BacklogPanelHost,
  FLOWS,
  SOURCES,
} from './types.js';

export function renderAllowedSlotChips(selected: string[]) {
  return selected.length === 0
    ? renderPlanningBadge('Any eligible slot')
    : selected.map((slot) => renderPlanningBadge(slot, 'positive'));
}

export function renderVisibleModelsError(host: BacklogPanelHost) {
  return host._visibleModelsError
    ? html`<div class="muted" role="status" data-testid="backlog-visible-models-error">
        Saved visible models could not be loaded: ${host._visibleModelsError}
      </div>`
    : nothing;
}

export function renderProjectChoice(
  host: BacklogPanelHost,
  value: string,
  onSelect: (project: string) => void,
  testId: string,
  disabled = false,
) {
  const options = getAvailableProjects(host);
  const customProjectActive = Boolean(value) && !options.includes(value);
  const customOption = '__custom__';
  const commandsReady = host._backlogQuery.ready;
  return html`<label>
    Project
    ${renderChoiceButtons({
      options: [...options, customOption],
      value: customProjectActive ? customOption : value,
      onSelect: (project) => onSelect(project === customOption ? '' : project),
      labels: { [customOption]: 'Custom' },
      testId: `${testId}-options`,
      disabled,
    })}
    ${customProjectActive || !value
      ? html`<input
          data-testid=${testId}
          placeholder="custom project name"
          .value=${value}
          ?disabled=${!commandsReady || disabled}
          @input=${(e: Event) => onSelect((e.target as HTMLInputElement).value)}
        />`
      : nothing}
  </label>`;
}

export function renderMetadataEditor(
  host: BacklogPanelHost,
  draft: BacklogMetadataDraft,
  onChange: (patch: Partial<BacklogMetadataDraft>) => void,
  testId: string,
  dispatchScopeDisabled = false,
  subject = testId,
) {
  const commandsReady = host._backlogQuery.ready;
  return html`<div class="create-grid" data-testid=${testId}>
    ${dispatchScopeDisabled
      ? html`<div class="wide muted">
          Project, source, flow, priority, and dispatch settings are locked while this item is
          linked to execution. Title, context, and tags remain editable.
        </div>`
      : nothing}
    <div class="wide">
      ${renderProjectChoice(
        host,
        draft.project,
        (project) => onChange({ project }),
        `${testId}-project`,
        dispatchScopeDisabled,
      )}
    </div>
    <label class="span-2">
      Source
      ${renderChoiceButtons({
        options: SOURCES,
        value: draft.sourceKind,
        onSelect: (sourceKind) => onChange({ sourceKind }),
        testId: `${testId}-source`,
        disabled: dispatchScopeDisabled,
      })}
    </label>
    <label class="span-2">
      Flow
      ${renderChoiceButtons({
        options: FLOWS,
        value: draft.flowType,
        onSelect: (flowType) => onChange({ flowType }),
        testId: `${testId}-flow`,
        disabled: dispatchScopeDisabled,
      })}
    </label>
    <label class="wide">
      Jira / GitHub ref
      <input
        data-testid=${`${testId}-source-ref`}
        placeholder="TAT-3463, owner/repo#1, or a URL"
        .value=${draft.sourceRef}
        ?disabled=${!commandsReady || dispatchScopeDisabled}
        @input=${(event: Event) =>
          onChange({ sourceRef: (event.target as HTMLInputElement).value })}
      />
      <span class="meta">Used as the title when Title is blank.</span>
    </label>
    <label class="wide">
      Title
      <input
        data-testid=${`${testId}-title`}
        placeholder="Concise operator-facing task title"
        .value=${draft.title}
        @input=${(event: Event) => onChange({ title: (event.target as HTMLInputElement).value })}
      />
    </label>
    <label class="wide notes-field">
      Task context markdown
      <voice-field .subject=${subject}>
        <textarea
          data-testid=${`${testId}-notes`}
          placeholder="Task context, constraints, and acceptance criteria"
          .value=${draft.notes}
          @input=${(event: Event) =>
            onChange({ notes: (event.target as HTMLTextAreaElement).value })}
        ></textarea>
      </voice-field>
      <span class="meta">Used as the title when both Title and ref are blank.</span>
    </label>
    <label class="span-2">
      Tags
      <input
        data-testid=${`${testId}-tags`}
        placeholder="roadmap, command-center"
        .value=${draft.tags}
        @input=${(event: Event) => onChange({ tags: (event.target as HTMLInputElement).value })}
      />
    </label>
    <label>
      Priority
      <input
        data-testid=${`${testId}-priority`}
        type="number"
        min="1"
        .value=${draft.priority}
        ?disabled=${!commandsReady || dispatchScopeDisabled}
        @input=${(event: Event) => onChange({ priority: (event.target as HTMLInputElement).value })}
      />
    </label>
    <label title=${AUTO_DISPATCH_TOOLTIP}>
      Auto-dispatch
      <input
        data-testid=${`${testId}-auto-dispatch`}
        type="checkbox"
        title=${AUTO_DISPATCH_TOOLTIP}
        .checked=${draft.autoDispatch}
        ?disabled=${!commandsReady || dispatchScopeDisabled}
        @change=${(event: Event) =>
          onChange({ autoDispatch: (event.target as HTMLInputElement).checked })}
      />
    </label>
  </div>`;
}
