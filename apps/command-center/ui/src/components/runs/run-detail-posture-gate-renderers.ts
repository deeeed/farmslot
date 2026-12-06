/**
 * Human-gate resource-posture choices (ADR-054, deliverable 7).
 *
 * Pure domain models, copy, preview projection, and resolution guards live in
 * `@farmslot/protocol/run-posture`. This module keeps the Command Center Lit
 * renderers and binds the Command Center gate state shape to those guards.
 */
import { html, nothing } from 'lit';

import {
  gateParkGateNotice,
  gateParkSummaryLine,
  type GateParkView,
  type ResourcePosture,
  type ResourcePostureGateChoice,
  type ResourcePosturePlan,
  type ResourcePostureTransition,
  type Run,
} from '@farmslot/protocol';
import {
  evaluatePostureChoiceForResolve,
  evaluatePostureChoiceWithheldReason,
  evaluatePostureResolveBlock,
  gateChoiceHelp,
  gateChoiceLabel,
  gateParkForDecision,
  isOperatorWaitPosture,
  policySourceLabel,
  postureChoiceHonored,
  postureGatePreviewLines,
  postureGatePreviewSummary,
  postureGateWithResolutionPreserved,
  rejectionMessage,
  RUN_POSTURE_GATE_CHOICES,
  type RunPostureResolutionFields,
} from '@farmslot/protocol/run-posture';

import { colors, fonts } from '../../styles/theme-tokens.js';

export {
  correlateResourcePostureTransition as correlatedPostureTransition,
  isTerminalResourcePostureOutcome as isTerminalPostureOutcome,
  RESOURCE_POSTURE_TRANSITION_POLL_LIMIT as POSTURE_TRANSITION_POLL_LIMIT,
  resourcePostureTransitionBaseline as postureTransitionBaseline,
  type ResourcePostureTransitionBaseline as PostureTransitionObservation,
  resourcePostureTransitions as postureTransitionsOf,
} from '@farmslot/protocol';
export {
  gateChoiceHelp,
  gateChoiceLabel,
  gateParkForDecision,
  pendingDecisionKey,
  POSTURE_TRANSITION_POLL_INTERVAL_MS,
  postureChoiceBecameInapplicable,
  postureChoiceHonored,
  postureGatePreviewLines,
  postureGatePreviewSummary,
  postureGateWithAdoptedTransition,
  postureResolutionFields,
  postureTransitionAttributed,
  RUN_POSTURE_GATE_CHOICES,
  type RunPostureGatePreviewLine,
  type RunPostureResolutionFields,
} from '@farmslot/protocol/run-posture';

/** Preview fetch state for one gate choice. */
export interface RunPostureGateState {
  choice: ResourcePostureGateChoice | null;
  status: 'idle' | 'loading' | 'ready' | 'error';
  plan?: ResourcePosturePlan;
  message?: string;
  /** Apply outcome recorded after the decision resolved, so a rejection is visible. */
  appliedTransition?: ResourcePostureTransition;
  /**
   * The Gateway's persisted posture for this run, when its status has been read.
   * `undefined` means the status is not known yet — never that the run is
   * outside an operator wait.
   */
  runPosture?: ResourcePosture;
  /**
   * The Gateway has not yet recorded a terminal transition for the resolution
   * that was just sent. Reported rather than showing an outcome that belongs to
   * something else.
   */
  reconciliationPending?: boolean;
  /** Whether `appliedTransition` was attributed by the Gateway or matched positionally. */
  appliedTransitionAttributed?: boolean;
}

/**
 * A gate state whose availability has been resolved from the Gateway's posture.
 * `runPosture` is required so callers and test fixtures cannot omit it.
 */
export type RunPostureGateStateWithAvailability = RunPostureGateState & {
  /** The Gateway's posture for this run; `undefined` only when it is unread. */
  runPosture: ResourcePosture | undefined;
};

const CC_REJECTION_LEAD = 'The Gateway rejected this choice, so pick another.';

export function postureChoicesApply(runPosture: ResourcePosture | undefined): boolean {
  return isOperatorWaitPosture(runPosture);
}

export function postureGateWithSelection(
  previous: RunPostureGateState,
  selection: Omit<RunPostureGateState, keyof RunPostureResolutionFields | 'runPosture'>,
): RunPostureGateState {
  return postureGateWithResolutionPreserved(previous, selection);
}

export function postureResolveBlockReason(
  state: RunPostureGateStateWithAvailability,
): string | null {
  const block = evaluatePostureResolveBlock(
    state,
    { canForwardChoice: true, runPosture: state.runPosture },
    { rejectionLead: CC_REJECTION_LEAD },
  );
  return block.kind === 'none' ? null : block.message;
}

export function canResolveWithPostureChoice(state: RunPostureGateStateWithAvailability): boolean {
  return postureResolveBlockReason(state) === null;
}

export function postureChoiceForResolve(
  state: RunPostureGateStateWithAvailability,
): ResourcePostureGateChoice | undefined {
  return evaluatePostureChoiceForResolve(state, {
    canForwardChoice: true,
    runPosture: state.runPosture,
  });
}

export function postureChoiceWithheldReason(
  state: RunPostureGateStateWithAvailability,
): string | null {
  return evaluatePostureChoiceWithheldReason(state.choice, {
    canForwardChoice: true,
    runPosture: state.runPosture,
  });
}

const GATE_PARK_STYLES = html`
  <style>
    .posture-park-notice {
      border: 1px solid ${colors.bgCardHover};
      border-radius: 4px;
      color: ${colors.textMuted};
      font-size: ${fonts.sizeXs};
      margin: 10px 0 0;
      padding: 6px 8px;
    }
    .posture-park-notice.blocked {
      border-color: ${colors.statusWarn};
      color: ${colors.statusWarn};
    }
    .posture-park-detail {
      font-family: ${fonts.mono};
      margin-top: 4px;
    }
  </style>
`;

/**
 * What the operator has to know before answering a gate on a parked run.
 * Renders whether or not the gate choices do.
 */
export function renderRunGateParkNotice(view: GateParkView | null): unknown {
  const notice = gateParkGateNotice(view);
  if (!view || !notice) return nothing;
  const blocked = notice.blocking;
  return html`
    ${GATE_PARK_STYLES}
    <div
      class="posture-park-notice ${blocked ? 'blocked' : ''}"
      role=${blocked ? 'alert' : 'note'}
      data-testid="run-posture-park-notice"
      data-kind=${notice.kind}
      data-slot-state=${view.slotState}
    >
      ${notice.message}
      <div class="posture-park-detail" data-testid="run-posture-park-notice-summary">
        ${gateParkSummaryLine(view)}
      </div>
      ${notice.refusal
        ? html`<div
            class="posture-park-detail"
            data-testid="run-posture-park-notice-refusal"
            data-superseded=${notice.refusalSuperseded ? 'true' : 'false'}
          >
            ${notice.refusalSuperseded ? 'An earlier restore' : 'The last restore'} refused
            (${notice.refusal.code}):
            ${notice.refusal.reason}${notice.refusalSuperseded
              ? ' — the Gateway now reports that slot available.'
              : ''}
          </div>`
        : nothing}
    </div>
  `;
}

export interface RunPostureGateRenderContext {
  state: RunPostureGateState;
  disabled: boolean;
  onSelect: (choice: ResourcePostureGateChoice | null) => void;
  /** The run this gate belongs to, for its park record. */
  run: Pick<Run, 'id' | 'park'>;
}

export function renderRunPostureGateChoices(ctx: RunPostureGateRenderContext): unknown {
  const { state } = ctx;
  const parkNotice = renderRunGateParkNotice(gateParkForDecision(ctx.run));
  if (!postureChoicesApply(state.runPosture)) return parkNotice;
  const plan = state.status === 'ready' ? state.plan : undefined;
  return html`
    <style>
      .posture-gate {
        margin: 10px 0 0;
        border-top: 1px solid ${colors.bgCard};
        padding-top: 10px;
      }
      .posture-gate-title {
        color: ${colors.textMuted};
        font-size: ${fonts.sizeXs};
        letter-spacing: 0.06em;
        text-transform: uppercase;
      }
      .posture-gate-choices {
        display: flex;
        flex-wrap: wrap;
        gap: 6px;
        margin-top: 6px;
      }
      .posture-gate-btn {
        background: transparent;
        border: 1px solid ${colors.bgCardHover};
        border-radius: 4px;
        color: ${colors.textMuted};
        cursor: pointer;
        font-family: ${fonts.mono};
        font-size: ${fonts.sizeXs};
        padding: 3px 8px;
      }
      .posture-gate-btn.selected {
        border-color: ${colors.accent};
        color: ${colors.accent};
      }
      .posture-gate-btn:disabled {
        cursor: default;
        opacity: 0.5;
      }
      .posture-gate-help,
      .posture-gate-summary,
      .posture-gate-line {
        color: ${colors.textMuted};
        font-size: ${fonts.sizeXs};
        margin-top: 4px;
      }
      .posture-gate-line {
        font-family: ${fonts.mono};
      }
      .posture-gate-error {
        color: ${colors.statusFail};
        font-size: ${fonts.sizeXs};
        margin-top: 6px;
      }
    </style>
    <div class="posture-gate" data-testid="run-posture-gate">
      ${parkNotice}
      <div class="posture-gate-title">Resource posture for this wait</div>
      <div class="posture-gate-choices">
        ${RUN_POSTURE_GATE_CHOICES.map(
          (choice) => html`
            <button
              class="posture-gate-btn ${state.choice === choice ? 'selected' : ''}"
              type="button"
              data-testid="run-posture-choice-${choice}"
              title=${gateChoiceHelp(choice)}
              ?disabled=${ctx.disabled}
              @click=${() => ctx.onSelect(state.choice === choice ? null : choice)}
            >
              ${gateChoiceLabel(choice)}
            </button>
          `,
        )}
      </div>
      ${state.choice
        ? html`<div class="posture-gate-help">${gateChoiceHelp(state.choice)}</div>`
        : html`<div class="posture-gate-help">
            No choice selected — the run's own policy applies.
          </div>`}
      ${state.status === 'loading'
        ? html`<div class="posture-gate-summary" data-testid="run-posture-preview-loading">
            Asking the Gateway what this would do…
          </div>`
        : nothing}
      ${state.status === 'error'
        ? html`<div class="posture-gate-error" role="alert" data-testid="run-posture-preview-error">
            ${state.message ?? 'Posture preview failed.'}
          </div>`
        : nothing}
      ${plan
        ? html`
            <div
              class="posture-gate-summary"
              data-testid="run-posture-preview-summary"
              data-policy-source=${plan.policySource}
              data-rejected=${plan.rejection ? 'true' : 'false'}
              data-choice-honored=${state.choice
                ? String(postureChoiceHonored(plan, state.choice))
                : 'none'}
            >
              ${postureGatePreviewSummary(plan)}
            </div>
            ${state.choice && !plan.rejection && !postureChoiceHonored(plan, state.choice)
              ? html`<div class="posture-gate-help" data-testid="run-posture-preview-not-honored">
                  The Gateway did not resolve this plan from the choice — it came from
                  ${policySourceLabel(plan.policySource)}. Resolving now applies that, not the
                  choice above.
                </div>`
              : nothing}
            ${postureGatePreviewLines(plan).map(
              (line) => html`
                <div
                  class="posture-gate-line"
                  data-testid="run-posture-preview-${line.action}-${line.capabilityId}"
                >
                  ${line.action} ${line.capabilityId} — ${line.reason}
                </div>
              `,
            )}
            ${plan.effects.length
              ? html`<div class="posture-gate-line" data-testid="run-posture-preview-effects">
                  Release effects: ${plan.effects.join('; ')}
                </div>`
              : nothing}
            ${plan.rejection
              ? html`<div
                  class="posture-gate-error"
                  role="alert"
                  data-testid="run-posture-preview-rejection"
                >
                  ${rejectionMessage(plan.rejection)}
                </div>`
              : nothing}
          `
        : nothing}
      ${state.appliedTransition?.rejection
        ? html`<div
            class="posture-gate-error"
            role="alert"
            data-testid="run-posture-apply-rejection"
          >
            ${rejectionMessage(state.appliedTransition.rejection)}
          </div>`
        : nothing}
    </div>
  `;
}
