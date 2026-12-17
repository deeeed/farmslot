import { html, nothing } from 'lit';

import { ROADMAP_DELIVERY_FILTERS } from '@farmslot/protocol';

import { renderChoiceButtons } from '../../shared/planning-choice-buttons.js';
import { renderToggleChips } from '../../shared/planning-controls.js';

import { setDeliveredExpanded } from './delivery-controller.js';
import { createRoadmapItem } from './mutations-controller.js';
import { refreshRoadmapList, syncRoadmapEditor } from './selection-controller.js';
import {
  getRoadmapProjects,
  getSelectedRoadmapItem,
  getTargetProjectOptions,
  newTitleForSubmit,
  toggleProjectSelection,
} from './selection-model.js';
import { CUSTOM_PROJECT, DEFAULT_REFINED_BODY, type RoadmapPanelHost, STAGES } from './types.js';

export function renderProjectPicker(
  host: RoadmapPanelHost,
  label: string,
  testId: string,
  value: string,
  onChange: (project: string) => void,
) {
  const projects = getRoadmapProjects(host);
  const selectedValue = projects.includes(value) ? value : CUSTOM_PROJECT;
  return html`<div class="field">
    ${label}
    ${renderChoiceButtons({
      options: [...projects, CUSTOM_PROJECT],
      value: selectedValue,
      onSelect: (project) => onChange(project === CUSTOM_PROJECT ? '' : project),
      labels: { [CUSTOM_PROJECT]: 'Custom' },
      testId: `${testId}-choices`,
    })}
    ${selectedValue === CUSTOM_PROJECT
      ? html`<input
          data-testid=${testId}
          placeholder="custom project name"
          .value=${value}
          @input=${(e: Event) => onChange((e.target as HTMLInputElement).value)}
        />`
      : nothing}
  </div>`;
}

export function renderTargetProjectPicker(
  host: RoadmapPanelHost,
  label: string,
  testId: string,
  selected: string[],
  onChange: (projects: string[]) => void,
) {
  return html`<div class="field">
    ${label}
    ${renderToggleChips({
      options: getTargetProjectOptions(host),
      selected,
      onToggle: (project) => onChange(toggleProjectSelection(selected, project)),
      testId,
    })}
  </div>`;
}

export function renderCreateForm(host: RoadmapPanelHost) {
  return html`<form @submit=${(event: Event) => void createRoadmapItem(host, event)}>
    <h2>Capture raw idea</h2>
    <div class="grid">
      <div class="full">
        ${renderProjectPicker(
          host,
          'Owner project',
          'roadmap-new-project',
          host._newProject,
          (project) => {
            host._newProject = project;
          },
        )}
      </div>
      <div class="full">
        ${renderTargetProjectPicker(
          host,
          'Target projects',
          'roadmap-new-target-projects',
          host._newTargetProjects,
          (projects) => {
            host._newTargetProjectsTouched = true;
            host._newTargetProjects = projects;
          },
        )}
      </div>
      <label class="full"
        >Title
        <input
          data-testid="roadmap-new-title"
          placeholder="Optional; first rough-idea line is used when blank"
          .value=${host._newTitle}
          @input=${(e: Event) => (host._newTitle = (e.target as HTMLInputElement).value)}
        />
      </label>
      <label
        >Tags
        <input
          data-testid="roadmap-new-tags"
          placeholder="roadmap, command-center"
          .value=${host._newTags}
          @input=${(e: Event) => (host._newTags = (e.target as HTMLInputElement).value)}
        />
      </label>
    </div>
    <label style="margin-top: 10px;"
      >Raw idea markdown
      <textarea
        data-testid="roadmap-new-body"
        class="idea"
        .value=${host._newBody}
        placeholder="Paste the rough task idea, links, constraints, and desired backlog splits here."
        @input=${(e: Event) => (host._newBody = (e.target as HTMLTextAreaElement).value)}
      ></textarea>
    </label>
    <div class="actions" style="margin-top: 10px;">
      <button
        data-testid="roadmap-create"
        ?disabled=${!host._listQuery.ready || host._busy === 'create' || !newTitleForSubmit(host)}
      >
        Save rough roadmap item
      </button>
      <button
        class="secondary"
        type="button"
        @click=${() => {
          host._newBody = DEFAULT_REFINED_BODY;
        }}
      >
        Use refined template
      </button>
    </div>
  </form>`;
}

export function renderFilters(host: RoadmapPanelHost) {
  return html`<div class="filters">
    <div class="field full">
      Project
      ${renderChoiceButtons({
        options: ['all', ...getRoadmapProjects(host)],
        value: host._filterProject,
        onSelect: (project) => {
          host._filterProject = project;
          void refreshRoadmapList(host);
        },
        labels: { all: 'All projects' },
        testId: 'roadmap-filter-project',
      })}
    </div>
    <div class="field full">
      Stage
      ${renderChoiceButtons({
        options: STAGES,
        value: host._filterStage,
        onSelect: (stage) => {
          host._filterStage = stage;
          void refreshRoadmapList(host);
        },
        testId: 'roadmap-filter-stage',
      })}
    </div>
    <label
      >Tags
      <input
        data-testid="roadmap-filter-tags"
        placeholder="comma-separated"
        .value=${host._filterTags}
        @change=${(e: Event) => {
          host._filterTags = (e.target as HTMLInputElement).value;
          void refreshRoadmapList(host);
        }}
      />
    </label>
    <div class="field full">
      Delivery
      ${renderChoiceButtons({
        options: ROADMAP_DELIVERY_FILTERS,
        value: host._filterDelivery,
        labels: { all: 'All outcomes', undelivered: 'Undelivered', delivered: 'Delivered' },
        onSelect: (filter) => {
          host._filterDelivery = filter;
          if (filter === 'undelivered') setDeliveredExpanded(host, false);
          if (filter === 'delivered') setDeliveredExpanded(host, true);
          syncRoadmapEditor(host, getSelectedRoadmapItem(host));
        },
        testId: 'roadmap-filter-delivery',
      })}
    </div>
    <label
      >Search
      <input
        data-testid="roadmap-filter-search"
        .value=${host._filterSearch}
        @change=${(e: Event) => {
          host._filterSearch = (e.target as HTMLInputElement).value;
          void refreshRoadmapList(host);
        }}
      />
    </label>
    <label>
      Archived
      <input
        data-testid="roadmap-filter-archived"
        type="checkbox"
        .checked=${host._includeArchived}
        @change=${(e: Event) => {
          host._includeArchived = (e.target as HTMLInputElement).checked;
          void refreshRoadmapList(host);
        }}
      />
    </label>
  </div>`;
}
