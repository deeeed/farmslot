import { html, nothing } from 'lit';
import { keyed } from 'lit/directives/keyed.js';

import type {
  FlowType,
  NativeSessionCatalogResult,
  ProjectConfig,
  QaInput,
} from '@farmslot/protocol';

import '../shared/choice-picker.js';
import './dispatch-native-profiles.js';

import { renderQaProfileControl } from '../shared/qa-profile-control.js';

import {
  dispatchNativeProfileKey,
  type DispatchNativeProfileSelection,
} from './dispatch-native-profile-model.js';
import { parseQaInputOverrides, qaDispatchReview } from './dispatch-wizard-draft.js';

export interface DispatchNativeProfileControlRenderContext {
  scope: string;
  catalog: NativeSessionCatalogResult | undefined;
  runner: string;
  slotId: string;
  project: string;
  refreshVersion: number;
  disabled: boolean;
  onSelect: (selection: DispatchNativeProfileSelection) => void;
}

export function renderDispatchNativeProfileControl(ctx: DispatchNativeProfileControlRenderContext) {
  return keyed(
    ctx.scope,
    html`<dispatch-native-profiles
      .catalog=${ctx.catalog}
      .runner=${ctx.runner}
      .slotId=${ctx.slotId}
      .project=${ctx.project}
      .refreshVersion=${ctx.refreshVersion}
      .disabled=${ctx.disabled}
      @dispatch-native-profile-change=${(event: CustomEvent<DispatchNativeProfileSelection>) => {
        if (
          event.detail.key !==
          dispatchNativeProfileKey({
            runner: ctx.runner,
            slotId: ctx.slotId,
            project: ctx.project,
            refreshVersion: ctx.refreshVersion,
          })
        )
          return;
        ctx.onSelect(event.detail);
      }}
    ></dispatch-native-profiles>`,
  );
}

export interface DispatchWorkflowControlsRenderContext {
  flowType: FlowType | null;
  project: string;
  projectConfig: ProjectConfig | undefined;
  reviewMachine: string;
  workspaceMachine: string;
  reviewMachines: readonly string[];
  reviewAutoFinish: boolean;
  reviewPoolsError: string;
  workflowSelectionError: string | null;
  qaProfileId: string;
  qaInputsText: string;
  domain: string;
  availableDomains: readonly string[];
  setReviewMachine: (machine: string) => void;
  setReviewAutoFinish: (autoFinish: boolean) => void;
  setDomain: (domain: string) => void;
  setQaProfileId: (profileId: string) => void;
  setQaInputsText: (text: string) => void;
}

export function renderDispatchWorkflowControls(ctx: DispatchWorkflowControlsRenderContext) {
  if (ctx.flowType === 'review-pr') return renderReviewWorkflowControls(ctx);
  if (ctx.flowType === 'qa') return renderQaWorkflowControls(ctx);
  return nothing;
}

function renderReviewWorkflowControls(ctx: DispatchWorkflowControlsRenderContext) {
  const showReviewMachinePicker = ctx.reviewMachines.length > 1 || Boolean(ctx.reviewMachine);
  return html`<div class="config-group">
    ${showReviewMachinePicker
      ? html`<label class="section-label"
          >Review machine
          <choice-picker
            data-testid="dispatch-review-machine"
            .value=${ctx.reviewMachine}
            ?disabled=${!ctx.project}
            @change=${(event: Event) =>
              ctx.setReviewMachine((event.target as HTMLSelectElement).value)}
          >
            <option value="">
              ${ctx.project
                ? `Automatic · ${ctx.workspaceMachine || 'project default'}`
                : 'Choose a project first'}
            </option>
            ${ctx.reviewMachines.map(
              (machine) => html`<option value=${machine}>${machine}</option>`,
            )}
          </choice-picker>
        </label>`
      : nothing}
    <p class="section-help">Reviews run in a temporary workspace without using an app slot.</p>
    <label
      ><input
        type="checkbox"
        data-testid="dispatch-review-auto-finish"
        .checked=${ctx.reviewAutoFinish}
        @change=${(event: Event) =>
          ctx.setReviewAutoFinish((event.target as HTMLInputElement).checked)}
      />Publish and finish automatically</label
    >
    <p class="section-help">
      Otherwise, pause at the review gate so you can ask the reviewer questions.
    </p>
    ${ctx.reviewPoolsError
      ? html`<p class="section-help" role="alert">${ctx.reviewPoolsError}</p>`
      : nothing}
    ${ctx.project && ctx.workflowSelectionError
      ? html`<p class="section-help" role="alert">${ctx.workflowSelectionError}</p>`
      : nothing}
  </div>`;
}

function renderQaWorkflowControls(ctx: DispatchWorkflowControlsRenderContext) {
  const config = ctx.projectConfig?.qa;
  const review = qaDispatchReview(config, ctx.qaProfileId, ctx.projectConfig?.workflowDefaults);
  const selectedId = review.qaProfileId;
  const selected = config?.profiles.find((profile) => profile.id === selectedId);
  let fieldInputs: Record<string, QaInput> | undefined;
  try {
    fieldInputs = { ...review.qaInputs, ...parseQaInputOverrides(ctx.qaInputsText) };
  } catch {
    // Invalid advanced JSON is already shown by the workflow error below. Preserve it for correction.
    fieldInputs = undefined;
  }
  return html`<div class="config-group" data-testid="dispatch-qa-profile-controls">
    ${ctx.availableDomains.length
      ? html`<label class="section-label"
          >Domain
          <choice-picker
            data-testid="dispatch-qa-domain"
            .value=${ctx.domain}
            @change=${(event: Event) => ctx.setDomain((event.target as HTMLSelectElement).value)}
          >
            <option value="">Project default</option>
            ${ctx.availableDomains.map(
              (domain) => html`<option value=${domain}>${domain}</option>`,
            )}
          </choice-picker>
        </label>`
      : nothing}
    ${renderQaProfileControl({
      config,
      value: selectedId,
      projectSelected: !!ctx.project,
      testId: 'dispatch-qa-profile',
      inputs: fieldInputs,
      changeInputs: fieldInputs
        ? (inputs) => {
            ctx.setQaInputsText(JSON.stringify(inputs, null, 2));
          }
        : undefined,
      change: (id) => {
        ctx.setQaProfileId(id);
        ctx.setQaInputsText('');
      },
    })}
    ${config
      ? html`<details data-testid="dispatch-qa-advanced">
          <summary>Advanced inputs</summary>
          <label class="section-label" for="qa-inputs">Input overrides (JSON)</label>
          <textarea
            id="qa-inputs"
            data-testid="dispatch-qa-inputs"
            class="ticket-input"
            rows="4"
            .value=${ctx.qaInputsText}
            placeholder=${JSON.stringify(selected?.inputs ?? {}, null, 2)}
            @input=${(event: InputEvent) =>
              ctx.setQaInputsText((event.target as HTMLTextAreaElement).value)}
          ></textarea>
          <p class="section-help">
            Leave empty to use the profile inputs. The farm's skill selects its validation recipes.
            Fix invalid JSON here before editing the profile fields.
          </p>
        </details>`
      : nothing}
    ${config && ctx.workflowSelectionError
      ? html`<p class="section-help" role="alert">${ctx.workflowSelectionError}</p>`
      : nothing}
  </div>`;
}
