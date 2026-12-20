import { html, LitElement, nothing } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';

import {
  assertPRMonitorConfig,
  type ConfigGitHubAccountsResult,
  DEFAULT_PR_REVIEW_OPTIONS,
  isPRWorkspaceExecutionProfile,
  monitoredPRUrl,
  parseGitHubPullUrl,
  type PRExecutionProfile,
  type PRMonitorConfig,
  type PRRepairTier,
  type PRRepairWorkspaceExecutionProfile,
  prReviewBlockedReason,
  type PRReviewIntent,
  prReviewWorkflow,
  type PRRuleActionRecord,
  type PRRuleNotification,
  type PRSourceAccount,
  type PRTeamProfile,
  type QueueItem,
  reasoningEffortLabel,
  type RunListRow,
  type SlotStatus,
  workspacePolicyTargetLabel,
  workspaceTransportLabel,
} from '@farmslot/protocol';

import '../shared/choice-picker.js';
import './pr-execution-picker.js';
import './pr-github-account-picker.js';

import { colors } from '../../styles/theme-tokens.js';
import type { ChoicePicker } from '../shared/choice-picker.js';

import { prAutomationStyles } from './pr-automation-styles.js';
import { newPRExecution } from './pr-execution-picker.js';
import { reviewRunLabel } from './pr-review-status.js';

function formatCardTime(value?: string) {
  return value ? new Date(value).toLocaleString() : 'Not observed yet';
}
function cardRunLink(id = '') {
  const href = `#sessions?kind=run&run=${encodeURIComponent(id)}`;
  return id ? html`<a href=${href}>Open run</a>` : nothing;
}

export function reviewCard(
  intent: PRReviewIntent,
  teams: PRTeamProfile[],
  runs: RunListRow[],
  queue: QueueItem[],
  disabled: boolean,
  decide: (id: string, action: 'accept' | 'defer') => void,
  contextual = false,
  blockedReason?: string,
) {
  const run = runs.find((item) => item.id === intent.runId);
  const queued = queue.find((item) => item.id === intent.queueItemId);
  const trace = run?.repeatReviewContext?.session;
  const active = intent.contributions.filter((item) => item.eligible);
  const reviewBlock =
    blockedReason ??
    active.map((source) => prReviewBlockedReason(source.reviewObservation)).find(Boolean);
  const controllable =
    !intent.runId &&
    !reviewBlock &&
    active.length > 0 &&
    !['running', 'completed', 'failed', 'withdrawn'].includes(intent.status);
  return html`<article class="card" data-review-id=${intent.id} data-review-status=${intent.status}>
    <div class="row">
      ${contextual
        ? nothing
        : html`<a href=${monitoredPRUrl(intent.pr)} target="_blank" rel="noopener noreferrer"
            >${intent.pr.repo}#${intent.pr.number}</a
          >`}<span
        >Review run:
        ${reviewBlock && !intent.runId ? 'Not needed' : reviewRunLabel(intent.status)}</span
      ><span class="muted">${intent.reviewProfile} · Round ${intent.round ?? 1}</span>
    </div>
    ${!intent.runId ? html`<p class="muted">No run has started for this request.</p>` : nothing}
    <p>
      <code>${intent.headSha.slice(0, 12)}</code> ${intent.reviewedSha
        ? html` · Reviewed <code>${intent.reviewedSha.slice(0, 12)}</code>`
        : nothing}
    </p>
    ${reviewBlock
      ? html`<p class="muted">${reviewBlock}</p>`
      : intent.waitingReason
        ? html`<p class="muted">${intent.waitingReason}</p>`
        : nothing}
    <details class="review-config-details">
      <summary>Review setup and matching rules</summary>
      ${intent.contributions.map((source) => {
        const review = source.review ?? DEFAULT_PR_REVIEW_OPTIONS;
        const execution = source.execution;
        return html`<div>
          <p>
            ${teams.find((team) => team.id === source.teamId)?.config.name ?? 'Team'} ·
            ${source.submissionId ? 'Direct request' : 'Trigger rule'}${source.eligible
              ? ''
              : ' · no longer eligible'}
          </p>
          <p class="muted">
            ${prReviewWorkflow(review) === 'qa'
              ? review.qaProfileId
                ? `QA · ${review.qaProfileId}`
                : 'QA'
              : `${review.mode.toUpperCase()} · Review`}
          </p>
          ${execution
            ? html`<p class="muted">
                ${execution.workspacePolicy ? 'Review machines:' : 'Slots:'}
                ${execution.workspacePolicy
                  ? `${workspacePolicyTargetLabel(execution.workspacePolicy)} · ${workspaceTransportLabel(execution.transport)}`
                  : execution.slotPolicy.kind === 'exact'
                    ? execution.slotPolicy.slotId
                    : execution.slotPolicy.allowedSlots.join(', ')}<br />Models:
                ${execution.models
                  .map(
                    (model) =>
                      `${model.runner}/${model.model}${model.effort ? `/${model.effort}` : ''}`,
                  )
                  .join(' → ')}
              </p>`
            : nothing}
          ${source.configurationErrors.map((error) => html`<p class="error">${error}</p>`)}
          <p class="muted">${source.reasons.join('; ')}</p>
        </div>`;
      })}
    </details>
    ${run?.slotId
      ? html`<p>
          Assigned ${run.slotId} ·
          ${run.metrics.runner}/${run.metrics.model}/${reasoningEffortLabel(run.effort)}
        </p>`
      : queued?.slotId
        ? html`<p>
            Selected ${queued.slotId} · ${queued.model}/${reasoningEffortLabel(queued.effort)}
          </p>`
        : nothing}
    ${trace
      ? html`<p>
          Session
          ${trace.continuity}${trace.refusalReason
            ? ` · ${trace.refusalReason}`
            : ''}${trace.sessionId ? ` · ${trace.sessionId}` : ''}
        </p>`
      : nothing}
    <div class="row actions">
      ${cardRunLink(intent.runId)}<button
        ?disabled=${disabled || !controllable || intent.status === 'needs-configuration'}
        @click=${() => decide(intent.id, 'accept')}
      >
        Start review</button
      ><button ?disabled=${disabled || !controllable} @click=${() => decide(intent.id, 'defer')}>
        Defer
      </button>
    </div>
  </article>`;
}

export function ruleNotificationCard(
  note: PRRuleNotification,
  disabled: boolean,
  acknowledge: () => void,
) {
  return html`<article class="card" data-rule-notification=${note.id}>
    <h3>${note.teamName} · ${note.ruleName}</h3>
    <a href=${monitoredPRUrl(note.pr)} target="_blank" rel="noopener noreferrer"
      >${note.pr.repo}#${note.pr.number}: ${note.title}</a
    >
    <p>${note.reasons.join('; ')}</p>
    <p class="muted">
      ${formatCardTime(note.createdAt)} · ${note.current ? 'Current match' : 'Historical match'}
    </p>
    ${note.acknowledgedAt
      ? html`<p class="muted">Acknowledged ${formatCardTime(note.acknowledgedAt)}</p>`
      : html`<button
          data-testid="pr-rule-notification-ack"
          ?disabled=${disabled}
          @click=${acknowledge}
        >
          Acknowledge
        </button>`}
  </article>`;
}

export function ruleActionCard(action: PRRuleActionRecord, disabled: boolean, open: () => void) {
  return html`<article class="card" data-rule-monitor-action=${action.id}>
    <h3>
      ${action.ruleName} · ${action.kind === 'monitor' ? 'Monitor enrollment' : 'Notification'}
    </h3>
    <p>${action.subject.pr.repo}#${action.subject.pr.number} · ${action.status}</p>
    ${action.error ? html`<p class="error">${action.error}</p>` : nothing}
    ${action.monitorId
      ? html`<button ?disabled=${disabled} @click=${open}>Open monitor</button>`
      : nothing}
  </article>`;
}

export const RECOMMENDATION_LABEL: Record<string, string> = {
  WORKING: 'Working',
  NEEDS_ATTENTION: 'Needs Attn',
  IN_REVIEW: 'In Review',
  READY: 'Ready',
  WAITING_FOR_MERGE: 'Wait Merge',
  MERGED: 'Merged',
  CLOSED_WITHOUT_MERGE: 'Closed',
};
export function recommendationColor(rec: string | undefined): string {
  if (rec === 'WORKING') return colors.accentHover;
  if (rec === 'NEEDS_ATTENTION') return colors.statusFail;
  if (rec === 'IN_REVIEW') return colors.statusWarn;
  if (rec === 'READY' || rec === 'MERGED') return colors.statusOk;
  return rec === 'WAITING_FOR_MERGE' ? '#818cf8' : colors.textSecondary;
}

export interface PRMonitorFormSave {
  config: PRMonitorConfig;
  enabled: boolean;
  autoHandoffToLongTermMonitoring?: boolean;
}

@customElement('pr-monitor-form')
export class PRMonitorForm extends LitElement {
  @property() prUrl = '';
  @property({ attribute: false }) initial?: PRMonitorConfig;
  @property({ attribute: false }) initialAutoHandoff?: boolean;
  @property({ attribute: false }) projects: string[] = [];
  @property({ attribute: false }) slots: SlotStatus[] = [];
  @property({ type: Boolean }) publication = false;
  @property({ type: Boolean }) enabled = false;
  @property({ type: Boolean }) disabled = false;
  @state() private url = '';
  @property({ attribute: false }) accounts: ConfigGitHubAccountsResult['accounts'] = [];
  @property() accountError = '';
  @state() private accountHost = 'github.com';
  @state() private login = '';
  @state() private project = '';
  @state() private automatic = false;
  @state() private execution = newPRExecution();
  @state() private preservedWorkspaceExecution?: PRRepairWorkspaceExecutionProfile;
  @state() private preservedDefaultTier?: PRRepairTier;
  @state() private useSlotOverride = false;
  @state() private autoHandoff?: boolean;
  @state() private pollMinutes = 5;
  @state() private cooldownMinutes = 30;
  @state() private attempts = 2;
  @state() private checks = '';
  @state() private error = '';
  static styles = prAutomationStyles;

  protected willUpdate(changed: Map<string, unknown>) {
    if (changed.has('prUrl') && !this.initial) this.url = this.prUrl;
    if (changed.has('initialAutoHandoff')) this.autoHandoff = this.initialAutoHandoff;
    if (changed.has('initial') && this.initial) {
      const config = this.initial;
      this.url = monitoredPRUrl(config.pr);
      this.login = config.account.login;
      this.accountHost = config.account.host;
      this.project = config.project ?? '';
      this.automatic = config.policy.mode === 'automatic-repair';
      this.preservedDefaultTier =
        config.policy.mode === 'automatic-repair' ? config.policy.defaultTier : undefined;
      if (
        config.policy.mode === 'automatic-repair' &&
        isPRWorkspaceExecutionProfile(config.policy.execution)
      ) {
        this.preservedWorkspaceExecution = structuredClone(config.policy.execution);
        this.useSlotOverride = false;
        this.execution = newPRExecution();
      } else {
        this.preservedWorkspaceExecution = undefined;
        this.useSlotOverride = true;
        this.execution =
          config.policy.mode === 'automatic-repair' &&
          !isPRWorkspaceExecutionProfile(config.policy.execution)
            ? structuredClone(config.policy.execution)
            : newPRExecution();
      }
      this.pollMinutes = config.pollIntervalMs / 60_000;
      this.cooldownMinutes = config.cooldownMs / 60_000;
      this.attempts = config.automaticAttemptLimit;
      this.checks = config.watchedChecks.join('\n');
    }
  }
  private save(event: SubmitEvent) {
    event.preventDefault();
    this.error = '';
    try {
      const parsed = this.publication
        ? { repo: 'validation/validation', number: 1 }
        : (this.initial?.pr ?? parseGitHubPullUrl(this.url));
      if (!parsed) throw new Error('Enter a GitHub pull request URL');
      if (this.publication && !this.project) throw new Error('Choose a project');
      const repairExecution =
        this.preservedWorkspaceExecution && !this.useSlotOverride
          ? structuredClone(this.preservedWorkspaceExecution)
          : this.execution;
      const config: PRMonitorConfig = {
        pr: {
          host: this.initial?.pr.host ?? 'github.com',
          repo: parsed.repo,
          number: parsed.number,
        },
        account: { host: this.accountHost, login: this.login.trim() },
        ...(this.project ? { project: this.project } : {}),
        ...(this.initial?.teamId ? { teamId: this.initial.teamId } : {}),
        policy: this.automatic
          ? {
              mode: 'automatic-repair',
              execution: repairExecution,
              ...(this.preservedDefaultTier ? { defaultTier: this.preservedDefaultTier } : {}),
            }
          : { mode: 'notify-only' },
        pollIntervalMs: this.pollMinutes * 60_000,
        cooldownMs: this.cooldownMinutes * 60_000,
        automaticAttemptLimit: this.attempts,
        watchedChecks: this.checks
          .split('\n')
          .map((name) => name.trim())
          .filter(Boolean),
      };
      assertPRMonitorConfig(config);
      this.dispatchEvent(
        new CustomEvent<PRMonitorFormSave>('monitor-save', {
          detail: {
            config,
            enabled: this.enabled,
            ...(this.autoHandoff !== undefined
              ? { autoHandoffToLongTermMonitoring: this.autoHandoff }
              : {}),
          },
          bubbles: true,
          composed: true,
        }),
      );
    } catch (error) {
      this.error = error instanceof Error ? error.message : String(error);
    }
  }
  private renderExecutionControl() {
    if (!this.automatic) return nothing;
    if (this.preservedWorkspaceExecution && !this.useSlotOverride) {
      return html`<p class="muted" data-testid="pr-monitor-preserved-workspace">
        Preserving 0-slot workspace repair policy
        (${workspacePolicyTargetLabel(this.preservedWorkspaceExecution.workspacePolicy)},
        ${this.preservedWorkspaceExecution.repairTier}).
        <button
          type="button"
          @click=${() => {
            this.useSlotOverride = true;
          }}
        >
          Switch to slot policy
        </button>
      </p>`;
    }
    return html`<pr-execution-picker
      .project=${this.project}
      .slots=${this.slots}
      .value=${this.execution}
      .disabled=${this.disabled}
      @execution-change=${(event: CustomEvent<PRExecutionProfile>) => {
        if (isPRWorkspaceExecutionProfile(event.detail))
          throw new Error('Repair requires a slot execution policy');
        this.useSlotOverride = true;
        this.execution = event.detail;
      }}
    ></pr-execution-picker>`;
  }
  render() {
    return html`<form @submit=${this.save}>
      <fieldset ?disabled=${this.disabled}>
        <div class="grid">
          ${this.publication
            ? nothing
            : html`<label
                >PR URL<input
                  type="url"
                  required
                  .value=${this.url}
                  ?disabled=${Boolean(this.initial)}
                  placeholder="https://github.com/owner/repo/pull/42"
                  @input=${(event: Event) => {
                    this.url = (event.target as HTMLInputElement).value;
                  }}
              /></label>`}
          <pr-github-account-picker
            .accounts=${this.accounts}
            .value=${{ host: this.accountHost, login: this.login }}
            .disabled=${this.disabled || (Boolean(this.initial) && !this.publication)}
            .error=${this.accountError}
            @account-change=${(event: CustomEvent<PRSourceAccount>) => {
              event.stopPropagation();
              this.login = event.detail.login;
              this.accountHost = event.detail.host;
            }}
          ></pr-github-account-picker>
          <label
            >Project<choice-picker
              .value=${this.project}
              ?disabled=${this.publication && Boolean(this.initial?.project)}
              ?required=${this.publication || this.automatic}
              @change=${(event: Event) => {
                this.project = (event.target as ChoicePicker).value;
              }}
            >
              <option value="">Monitoring only, no project</option>
              ${[...new Set([...this.projects, this.project].filter(Boolean))].map(
                (name) => html`<option .value=${name}>${name}</option>`,
              )}
            </choice-picker></label
          >
          <label
            >Response<choice-picker
              .value=${this.automatic ? 'automatic' : 'notify'}
              @change=${(event: Event) => {
                this.automatic = (event.target as ChoicePicker).value === 'automatic';
              }}
            >
              <option value="notify">Notify only</option>
              <option value="automatic">Automatically run PR completion</option>
            </choice-picker></label
          >
        </div>
        ${this.publication
          ? html`<label class="check"
                ><input
                  type="checkbox"
                  .checked=${this.enabled}
                  @change=${(event: Event) => {
                    this.enabled = (event.target as HTMLInputElement).checked;
                  }}
                />Monitor newly published PRs from this project</label
              >
              <p class="muted">
                Opt-in applies to new publications. Existing PRs are not imported.
              </p>`
          : nothing}
        ${this.renderExecutionControl()}
        <details>
          <summary data-testid="pr-monitor-limits">Monitoring limits and checks</summary>
          <div class="grid">
            <label
              >Poll interval, minutes<input
                data-testid="pr-monitor-interval"
                type="number"
                min="1"
                max="1440"
                required
                .value=${String(this.pollMinutes)}
                @input=${(event: Event) => {
                  this.pollMinutes = Number((event.target as HTMLInputElement).value);
                }}
            /></label>
            <label
              >Automatic attempts per incident<input
                type="number"
                min="1"
                max="20"
                required
                .value=${String(this.attempts)}
                @input=${(event: Event) => {
                  this.attempts = Number((event.target as HTMLInputElement).value);
                }}
            /></label>
            <label
              >Retry cooldown, minutes<input
                type="number"
                min="1"
                max="10080"
                required
                .value=${String(this.cooldownMinutes)}
                @input=${(event: Event) => {
                  this.cooldownMinutes = Number((event.target as HTMLInputElement).value);
                }}
            /></label>
            <label
              >Watched check names, one per line<textarea
                rows="3"
                .value=${this.checks}
                placeholder="Empty watches all checks"
                @input=${(event: Event) => {
                  this.checks = (event.target as HTMLTextAreaElement).value;
                }}
              ></textarea>
            </label>
          </div>
        </details>
        ${this.error ? html`<p role="alert" class="error">${this.error}</p>` : nothing}
        <button data-testid="pr-monitor-save" class="primary" type="submit">
          ${this.disabled ? 'Saving…' : 'Save monitoring'}
        </button>
      </fieldset>
    </form>`;
  }
}
