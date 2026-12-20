import { css, html, LitElement, nothing, unsafeCSS } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';
import { repeat } from 'lit/directives/repeat.js';

import {
  assessmentChoiceOptions,
  type AssessmentFeedbackVerdict,
  type AssessmentHistoryResult,
  type AssessmentRecord,
  type AssessmentReport,
  type AssessmentSummary,
  failureTriageCause,
  Methods,
  retrospectiveResolvedActionPresentation,
  type RunDecision,
  type RunGetResult,
  viewChoiceField,
} from '@farmslot/protocol';
import { resourceQuery } from '@farmslot/protocol/client-cache';

import './assessment-suggestion-panel.js';

import { gateway } from '../../gateway-client.js';
import { getResourceWorkspaceKey } from '../../resource-cache.js';
import { colors } from '../../styles/theme-tokens.js';
import { getHashParam } from '../../utils/url-state.js';
import { viewBinding, ViewStateBindings } from '../../utils/view-state.js';
import { ResourceQueryController } from '../shared/resource-query-controller.js';

import { readAssessment } from './assessment-resources.js';

function resolvedDecisionActionLabel(decision: RunDecision): string | undefined {
  if (!decision.resolvedAction) return undefined;
  const listed = decision.actions.find((action) => action.id === decision.resolvedAction)?.label;
  if (listed) return listed;
  if (decision.type === 'retrospective') {
    return retrospectiveResolvedActionPresentation(decision.resolvedAction).label;
  }
  return decision.resolvedAction;
}

function adviceRating(record: AssessmentRecord): string {
  const feedback = record.feedback.filter((item) => item.questionId === 'action').at(-1);
  return feedback
    ? `Your rating: ${feedback.verdict} · Advice used: ${feedback.adviceUsed ? 'yes' : 'no'}`
    : 'Not rated';
}

@customElement('assessment-panel')
export class AssessmentPanel extends LitElement {
  @property({ attribute: false }) injectedHistory: AssessmentHistoryResult | null = null;
  @property({ attribute: false }) injectedSummary: AssessmentSummary | null = null;
  @state() private records: AssessmentRecord[] = [];
  @state() private historyFilter:
    | 'all'
    | 'decision-advice'
    | 'acceptance-evidence'
    | 'failure-triage'
    | 'static-review-checklist'
    | 'copilot-context'
    | 'review-routing' = 'all';
  @state() private summary: AssessmentSummary | null = null;
  @state() private error = '';
  @state() private busy = false;
  @state() private auditError = '';
  private onHashChange = () => {
    this.selectedId = getHashParam('assessment');
    if (this.busy) this.reloadPending = true;
    else void this.load();
  };
  private readonly assessmentSummary: ResourceQueryController<AssessmentSummary> =
    new ResourceQueryController<AssessmentSummary>(this, (state) => {
      if (this.injectedHistory || !this.isConnected) return;
      if (state.status !== 'ready') this.historyReady = false;
      if (!this.assessmentSummary.belongsToWorkspace || state.data === undefined) {
        this.records = [];
        this.summary = null;
        this.cursor = undefined;
        this.clearOutcomeObservers();
      }
      if (state.error) this.error = state.error.message;
      if (state.status === 'ready') {
        if (this.busy) this.reloadPending = true;
        else void this.load(false, false);
      }
    });
  private reloadPending = false;
  private historyReady = false;
  private loadedPages = 1;
  private readonly decisionOutcomes = new Map<string, { label: string; final: boolean }>();
  private readonly outcomeResources = new Map<string, ResourceQueryController<RunGetResult>>();
  private readonly expandedOutcomeIds = new Set<string>();
  @state() private selectedId = getHashParam('assessment');
  @state() private cursor?: string;
  private readonly displayChoices = new ViewStateBindings(this, [
    viewBinding(
      viewChoiceField<typeof this.historyFilter>('assessmentConsumer', 'all', [
        'all',
        'decision-advice',
        'acceptance-evidence',
        'failure-triage',
        'static-review-checklist',
        'copilot-context',
        'review-routing',
      ]),
      () => this.historyFilter,
      (value) => {
        this.historyFilter = value;
      },
    ),
  ]);

  static styles = css`
    :host {
      display: block;
      padding: 16px;
      color: ${unsafeCSS(colors.textPrimary)};
    }
    h2 {
      margin: 0 0 8px;
    }
    p {
      color: ${unsafeCSS(colors.textMuted)};
    }
    button,
    select,
    input {
      background: ${unsafeCSS(colors.bgSurface)};
      color: inherit;
      border: 1px solid ${unsafeCSS(colors.bgCard)};
      border-radius: 4px;
      padding: 6px;
      cursor: pointer;
    }
    form {
      display: flex;
      flex-wrap: wrap;
      align-items: end;
      gap: 12px;
    }
    label {
      display: flex;
      flex-direction: column;
      gap: 4px;
      font-size: 12px;
    }
    input[name='evidence'] {
      min-width: 220px;
    }
    section {
      border-top: 1px solid ${unsafeCSS(colors.bgCard)};
      padding: 12px 0;
    }
    .stats {
      display: flex;
      gap: 20px;
      flex-wrap: wrap;
      margin: 16px 0;
    }
    article {
      border: 1px solid ${unsafeCSS(colors.bgCard)};
      border-radius: 6px;
      padding: 12px;
      margin: 12px 0;
    }
    .error {
      color: ${unsafeCSS(colors.statusFail)};
    }
    .muted {
      color: ${unsafeCSS(colors.textMuted)};
    }
    a {
      color: ${unsafeCSS(colors.accent)};
    }
    pre {
      white-space: pre-wrap;
      word-break: break-word;
    }
    table {
      width: 100%;
      border-collapse: collapse;
    }
    th,
    td {
      text-align: left;
      padding: 8px;
      border-bottom: 1px solid ${unsafeCSS(colors.bgCard)};
    }
  `;
  connectedCallback() {
    super.connectedCallback();
    window.addEventListener('hashchange', this.onHashChange);
    if (this.injectedHistory) {
      this.records = this.injectedHistory.records;
      this.summary = this.injectedSummary;
      return;
    }
    this.assessmentSummary.setQuery(resourceQuery<AssessmentSummary>(Methods.ASSESSMENT_SUMMARY));
  }
  disconnectedCallback() {
    super.disconnectedCallback();
    window.removeEventListener('hashchange', this.onHashChange);
    this.clearOutcomeObservers();
  }
  private async load(more = false, refresh = false) {
    if (this.busy || this.injectedHistory || !this.isConnected) return;
    const owner = getResourceWorkspaceKey();
    const connection = gateway.connectionEpoch;
    const filter = this.historyFilter;
    const stillCurrent = () =>
      this.isConnected &&
      owner === getResourceWorkspaceKey() &&
      connection === gateway.connectionEpoch;
    this.busy = true;
    this.historyReady = false;
    try {
      const consumer = this.historyFilter === 'all' ? {} : { consumer: this.historyFilter };
      const [history, summary] = await Promise.all([
        readAssessment<AssessmentHistoryResult>(
          Methods.ASSESSMENT_LIST,
          {
            ...consumer,
            limit: 50,
            ...(more && this.cursor ? { before: this.cursor } : {}),
          },
          refresh,
        ),
        readAssessment<AssessmentSummary>(Methods.ASSESSMENT_SUMMARY, {}, refresh),
      ]);
      if (!stillCurrent()) return;
      const selectedId = this.selectedId;
      let page = history;
      let refreshed = history.records;
      if (!more && !selectedId) {
        for (let i = 1; i < this.loadedPages && page.nextCursor; i++) {
          page = await readAssessment<AssessmentHistoryResult>(
            Methods.ASSESSMENT_LIST,
            {
              ...consumer,
              limit: 50,
              before: page.nextCursor,
            },
            refresh,
          );
          refreshed = [...refreshed, ...page.records];
        }
      }
      const records = selectedId
        ? [
            await readAssessment<AssessmentRecord>(
              Methods.ASSESSMENT_GET,
              { id: selectedId },
              refresh,
            ),
          ]
        : more
          ? [...this.records, ...history.records]
          : refreshed;
      if (!stillCurrent()) return;
      if (filter !== this.historyFilter || selectedId !== this.selectedId) {
        this.reloadPending = true;
        return;
      }
      this.records = records;
      this.auditError =
        history.auditHealth.status === 'degraded'
          ? `${history.auditHealth.failedWritesSinceStart} assessment writes failed since startup. History may be incomplete.`
          : '';
      if (more) this.loadedPages++;
      this.cursor = page.nextCursor;
      const visibleOutcomes = new Set(
        this.records
          .filter((record) => selectedId === record.id || this.expandedOutcomeIds.has(record.id))
          .map((record) => record.id),
      );
      for (const id of this.outcomeResources.keys())
        if (!visibleOutcomes.has(id)) this.stopOutcomeObserver(id);
      for (const record of this.records) {
        if (
          (selectedId === record.id || this.expandedOutcomeIds.has(record.id)) &&
          ['decision-advice', 'failure-triage'].includes(record.consumer)
        )
          void this.loadDecisionOutcome(record);
      }
      this.summary = summary;
      this.historyReady = this.assessmentSummary.ready;
      this.error = '';
    } catch (error) {
      if (stillCurrent())
        this.error =
          error instanceof Error
            ? error.message
            : 'Assessment history could not be loaded. Retry the read.';
    } finally {
      this.busy = false;
      if (this.reloadPending) {
        this.reloadPending = false;
        void this.load(false, false);
      }
    }
  }
  private async feedback(
    record: AssessmentRecord,
    questionId: string,
    verdict: AssessmentFeedbackVerdict,
    used: boolean,
    evidenceRef: string,
    correctedAnswer?: string | boolean,
  ) {
    if (verdict === 'incorrect' && correctedAnswer === undefined) {
      this.error = 'Choose the corrected answer before saving an incorrect judgment.';
      return;
    }
    const owner = getResourceWorkspaceKey();
    const connection = gateway.connectionEpoch;
    const stillCurrent = () =>
      owner === getResourceWorkspaceKey() && connection === gateway.connectionEpoch;
    this.busy = true;
    try {
      if (!this.historyReady || !this.assessmentSummary.ready)
        throw new Error('Wait for current assessment history before acting.');
      const current = await readAssessment<AssessmentRecord>(
        Methods.ASSESSMENT_GET,
        { id: record.id },
        true,
      );
      if (!stillCurrent() || current.feedback.length !== record.feedback.length)
        throw new Error('Feedback changed; reload the assessment');
      const updated = await gateway.request<AssessmentRecord>(Methods.ASSESSMENT_FEEDBACK, {
        id: record.id,
        expectedRevision: record.feedback.length,
        questionId,
        verdict,
        adviceUsed: used,
        adviceShown: true,
        evidenceRef,
        ...(correctedAnswer !== undefined ? { correctedAnswer } : {}),
      });
      if (!stillCurrent()) return;
      this.records = this.records.map((r) => (r.id === updated.id ? updated : r));
      this.busy = false;
      await this.load();
    } catch (error) {
      if (stillCurrent())
        this.error =
          error instanceof Error
            ? error.message
            : 'Feedback was not saved. Retry the record read before acting again.';
    } finally {
      this.busy = false;
    }
  }
  private stopOutcomeObserver(id: string): void {
    const observer = this.outcomeResources.get(id);
    observer?.hostDisconnected();
    if (observer) this.removeController(observer);
    this.outcomeResources.delete(id);
    this.decisionOutcomes.delete(id);
  }
  private clearOutcomeObservers(): void {
    for (const id of this.outcomeResources.keys()) this.stopOutcomeObserver(id);
  }
  private loadDecisionOutcome(record: AssessmentRecord): void {
    const run = record.subject.run;
    const decision = run?.decision;
    if (
      !run ||
      (record.consumer !== 'failure-triage' && !decision) ||
      this.outcomeResources.has(record.id) ||
      this.injectedHistory
    )
      return;
    const observer = new ResourceQueryController<RunGetResult>(this, (state) => {
      const current = this.outcomeResources.get(record.id);
      // Lit connects a newly added controller before it is inserted in this map.
      if (!current) return;
      if (!current.belongsToWorkspace) {
        this.decisionOutcomes.delete(record.id);
        return;
      }
      const result = state.data;
      if (!result) {
        this.decisionOutcomes.set(record.id, {
          label: state.error ? 'Run outcome unavailable' : 'Checking run outcome…',
          final: false,
        });
        return;
      }
      const associated =
        record.consumer === 'failure-triage'
          ? (result.run?.decisions.filter((item) => item.triageAssessmentId === record.id) ?? [])
          : [];
      const resolved = result.run?.decisions.find((item) => item.id === decision?.id);
      this.decisionOutcomes.set(
        record.id,
        record.consumer === 'failure-triage' && associated.length
          ? {
              label: associated
                .map((item) => `${item.title}: ${resolvedDecisionActionLabel(item) ?? 'Pending'}`)
                .join(' · '),
              final: false,
            }
          : resolved?.resolvedAction
            ? {
                label: `${resolved.title}: ${resolvedDecisionActionLabel(resolved)}`,
                final: true,
              }
            : {
                label:
                  record.consumer === 'failure-triage'
                    ? 'No chosen action associated with this advice'
                    : resolved
                      ? 'Still pending'
                      : 'Decision no longer available in run',
                final: false,
              },
      );
    });
    this.outcomeResources.set(record.id, observer);
    observer.setQuery(resourceQuery<RunGetResult>(Methods.RUN_GET, { runId: run.id }));
  }
  private renderOutcomeError(id: string) {
    const observer = this.outcomeResources.get(id);
    return observer?.state.error
      ? html`<p class="error" role="alert">
          Could not load run outcome: ${observer.state.error.message}
          <button
            data-action="retry-outcome"
            ?disabled=${gateway.connectionState !== 'connected'}
            @click=${() => observer.retry()}
          >
            Retry
          </button>
        </p>`
      : nothing;
  }
  private get canExportSelected(): boolean {
    return (
      !this.selectedId ||
      this.records.some(
        (r) =>
          r.id === this.selectedId &&
          r.consumer !== 'smoke-test' &&
          r.status === 'completed' &&
          (r.subject.pr || r.subject.run),
      )
    );
  }
  private async exportReport() {
    if (!this.canExportSelected) {
      this.error = 'Select a completed workflow assessment to export its case.';
      return;
    }
    const owner = getResourceWorkspaceKey();
    const connection = gateway.connectionEpoch;
    this.busy = true;
    try {
      if (!this.historyReady || !this.assessmentSummary.ready)
        throw new Error('Wait for current assessment history before exporting.');
      const report = await gateway.request<AssessmentReport>(
        Methods.ASSESSMENT_REPORT,
        this.selectedId ? { assessmentId: this.selectedId } : {},
      );
      if (owner !== getResourceWorkspaceKey() || connection !== gateway.connectionEpoch) return;
      const url = URL.createObjectURL(
        new Blob([JSON.stringify(report, null, 2)], { type: 'application/json' }),
      );
      const link = document.createElement('a');
      link.href = url;
      link.download = `assessment-${report.reportId}.json`;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (error) {
      if (owner === getResourceWorkspaceKey() && connection === gateway.connectionEpoch)
        this.error =
          error instanceof Error
            ? error.message
            : 'Report could not be saved. Try again after checking gateway storage.';
    } finally {
      this.busy = false;
    }
  }
  render() {
    const s = this.summary;
    return html`
      <h2>Assessments</h2>
      <assessment-suggestion-panel
        @suggestion-completed=${() => this.load()}
      ></assessment-suggestion-panel>
      <p>
        Advisory only. No review, dispatch or publication action is applied. History covers the last
        30 days.
      </p>
      <label
        >History
        <select
          data-action="history-filter"
          .value=${this.historyFilter}
          ?disabled=${Boolean(this.selectedId)}
          @change=${(event: Event) => {
            this.historyFilter = (event.target as HTMLSelectElement).value as
              | 'all'
              | 'decision-advice'
              | 'acceptance-evidence'
              | 'failure-triage'
              | 'static-review-checklist'
              | 'copilot-context'
              | 'review-routing';
            this.loadedPages = 1;
            this.cursor = undefined;
            this.records = this.injectedHistory
              ? this.injectedHistory.records.filter(
                  (record) =>
                    this.historyFilter === 'all' || record.consumer === this.historyFilter,
                )
              : [];
            if (this.busy) this.reloadPending = true;
            else void this.load();
          }}
        >
          <option value="all">All assessments</option>
          <option value="decision-advice">Decision recommendations</option>
          <option value="failure-triage">Failure advice</option>
          <option value="acceptance-evidence">AC evidence</option>
          <option value="static-review-checklist">Static-review checklist</option>
          <option value="copilot-context">Co-Pilot context hints</option>
          <option value="review-routing">Review-routing advice</option>
        </select>
      </label>
      ${this.error && !this.historyReady
        ? html`<button
            data-action="retry"
            @click=${() => this.load(false, true)}
            ?disabled=${this.busy || gateway.connectionState !== 'connected'}
          >
            Retry
          </button>`
        : nothing}
      <button
        data-action="export"
        title=${this.canExportSelected
          ? 'Export assessment report'
          : 'Select a completed PR assessment to export its case'}
        @click=${() => this.exportReport()}
        ?disabled=${this.busy ||
        !this.canExportSelected ||
        (!this.injectedHistory && (!this.historyReady || !this.assessmentSummary.ready))}
      >
        ${this.selectedId ? 'Export selected case' : 'Export effectiveness snapshot'}
      </button>
      ${this.selectedId
        ? html`<a href="#intelligence?tab=assessments">Show all history</a>`
        : nothing}
      ${this.auditError ? html`<p role="alert" class="error">${this.auditError}</p>` : nothing}
      ${this.error ? html`<p class="error" role="alert">${this.error}</p>` : nothing}
      ${s
        ? html`<div class="stats">
              <span>${s.calls} assessment records</span><span>${s.completed} completed</span
              ><span>${s.failed} unavailable</span><span>${s.skipped} skipped / disabled</span
              ><span>${s.interrupted} interrupted</span
              ><span
                >${s.tokens} reported tokens · ${s.callsWithUsage}/${s.calls} attempts have complete
                token usage</span
              ><span
                >${s.attemptedCalls ?? 0} confirmed provider attempts ·
                ${s.unknownAttemptCalls ?? 0} unknown</span
              ><span
                >Provider latency across ${s.callsWithLatency} calls: median
                ${s.medianLatencyMs ?? '—'} ms · p95 ${s.p95LatencyMs ?? '—'} ms</span
              >
            </div>
            <p>
              ${s.uniqueCases} unique cases · ${s.labeledQuestions} operator-labeled questions ·
              ${s.insufficientContextQuestions} insufficient context · ${s.unlabeledQuestions}
              unlabeled. Operator labels, not independent ground truth. Smoke tests excluded.
            </p>
            <p>
              Recorded assessment duration: median ${s.endToEndMedianMs ?? 'unknown'} ms · p95
              ${s.endToEndP95Ms ?? 'unknown'} ms
            </p>
            <p>
              Model cost estimates: $${(s.knownEstimatedUsd ?? 0).toFixed(6)} · reported costs:
              $${(s.knownReportedUsd ?? 0).toFixed(6)} · legacy amount with unspecified cost source:
              $${(s.knownUnclassifiedUsd ?? 0).toFixed(6)} · ${s.unknownCharges ?? 'unknown'}
              requests with unknown charges. Conservative reservations:
              $${(s.reservedUsd ?? 0).toFixed(6)}. Completed snapshot cohorts:
              ${s.completedCases ?? 'unknown'}/${s.selectedCases ?? 'unknown'}. Workflow savings:
              not measured. Paired workflows at equal independently checked quality are required.
            </p>
            ${s.modelTotals?.length
              ? html`<details open data-model-totals>
                  <summary>Usage by provider and model</summary>
                  <ul>
                    ${s.modelTotals.map(
                      (model) =>
                        html`<li>
                          ${model.consumer} · ${model.provider}/${model.model}:
                          ${model.completed}/${model.calls} completed, ${model.attemptedCalls}
                          confirmed attempts, ${model.unknownAttemptCalls} attempts unknown ·
                          ${model.tokens} reported tokens (${model.callsWithUsage}/${model.calls}
                          records with complete usage) · $${model.knownEstimatedUsd.toFixed(6)}
                          estimated, $${model.knownReportedUsd.toFixed(6)} reported,
                          $${model.knownUnclassifiedUsd.toFixed(6)} unspecified ·
                          ${model.unknownCharges} unknown charges · provider median
                          ${model.medianLatencyMs ?? '—'} ms, assessment median
                          ${model.medianEndToEndMs ?? '—'} ms
                        </li>`,
                    )}
                  </ul>
                </details>`
              : nothing}`
        : nothing}
      ${s?.groups.map(
        (g) =>
          html`<p>
            ${g.consumer ?? 'review-intake'} · ${g.provider}/${g.model} · policy ${g.policyVersion}
            · questions ${g.questionSchemaHash.slice(0, 8)} · ${g.questionId}:
            ${g.correct}/${g.correct + g.incorrect} operator-judged correct,
            ${g.insufficientContext} insufficient context, ${g.unlabeled} unlabeled.
          </p>`,
      )}
      ${this.records.length === 0
        ? html`<p>
            ${this.historyFilter === 'decision-advice'
              ? 'No decision recommendations recorded.'
              : this.historyFilter === 'acceptance-evidence'
                ? 'No AC evidence assessments recorded.'
                : ['static-review-checklist', 'copilot-context', 'review-routing'].includes(
                      this.historyFilter,
                    )
                  ? 'No suggestions recorded for this workflow.'
                  : 'No assessments recorded. Ordinary run monitoring does not invoke this feature.'}
          </p>`
        : nothing}
      ${repeat(
        this.records,
        (record) => record.id,
        (record) =>
          html`<article id=${record.id}>
            <strong>${record.consumer} · ${record.status}</strong>
            <p>
              ${record.subject.pr
                ? `${record.subject.pr.repo}#${record.subject.pr.number} @ ${record.subject.pr.headSha.slice(0, 8)}`
                : record.subject.run
                  ? `${record.subject.run.project} · run ${record.subject.run.id} · ${record.subject.run.step} @ ${record.subject.run.snapshotHash.slice(0, 8)}`
                  : 'Synthetic connection test'}
              · ${record.startedAt}
              ${(record.consumer === 'decision-advice' ||
                record.consumer === 'failure-triage' ||
                record.consumer === 'acceptance-evidence' ||
                record.consumer === 'copilot-context') &&
              record.subject.run
                ? html` ·
                    <a href=${`#sessions?kind=run&run=${encodeURIComponent(record.subject.run.id)}`}
                      >${record.consumer === 'decision-advice'
                        ? 'View decision in run'
                        : 'View run'}</a
                    >`
                : nothing}
            </p>
            <p>
              ${record.consumer === 'acceptance-evidence' ? 'Evidence verdict' : 'Recommendation'}:
              ${record.subject.suggestion
                ? record.result?.status === 'completed'
                  ? Object.entries(record.result.answers ?? {})
                      .map(
                        ([id, answer]) =>
                          `${id}: ${answer.type === 'choice' ? answer.choice : 'Unavailable'}`,
                      )
                      .join(', ')
                  : record.status === 'started'
                    ? 'Pending'
                    : 'Unavailable'
                : record.consumer === 'failure-triage'
                  ? (failureTriageCause(record) ?? 'Unavailable')
                  : record.consumer === 'decision-advice'
                    ? record.result?.status === 'completed' &&
                      record.result.answers?.action?.type === 'choice'
                      ? record.result.answers.action.choice
                      : record.status === 'started'
                        ? 'Pending'
                        : 'Unavailable'
                    : record.consumer === 'acceptance-evidence'
                      ? record.result?.status === 'completed' &&
                        record.result.answers?.verdict?.type === 'choice'
                        ? record.result.answers.verdict.choice
                        : record.status === 'started'
                          ? 'Pending'
                          : 'Unavailable'
                      : (record.recommendation?.route ?? 'Not assessed')}
              ${record.subject.suggestion
                ? '· Advisory only; no workflow settings changed'
                : record.consumer === 'decision-advice'
                  ? `· ${adviceRating(record)}`
                  : record.consumer === 'failure-triage'
                    ? '· Advice only; an operator may associate a chosen action'
                    : record.consumer === 'acceptance-evidence'
                      ? '· Advisory only; AC ledger unchanged'
                      : `· ${record.recommendation?.reasons.join(', ') ?? ''} · Action: none`}
            </p>
            <p>
              ${record.result?.provider ?? record.requestedIdentity?.provider ?? 'No provider'} /
              ${record.result?.returnedModel ??
              record.result?.requestedModel ??
              record.requestedIdentity?.model ??
              'No model'}
              · ${record.result?.error ?? record.result?.monitoringError ?? ''}
            </p>
            <details
              ?open=${Boolean(this.selectedId)}
              @toggle=${(event: Event) => {
                if (!['decision-advice', 'failure-triage'].includes(record.consumer)) return;
                if ((event.currentTarget as HTMLDetailsElement).open) {
                  this.expandedOutcomeIds.add(record.id);
                  void this.loadDecisionOutcome(record);
                } else {
                  this.expandedOutcomeIds.delete(record.id);
                  this.stopOutcomeObserver(record.id);
                }
              }}
            >
              <summary>
                ${record.consumer === 'decision-advice' || record.consumer === 'failure-triage'
                  ? 'Decision, outcome and feedback'
                  : 'Answers, provenance and feedback'}
              </summary>
              ${record.consumer === 'decision-advice' && record.subject.run?.decision
                ? html`<section>
                    <h4>${record.subject.run.decision.type}</h4>
                    <p>${record.subject.run.decision.description}</p>
                    <ul>
                      ${record.subject.run.decision.actions.map(
                        (action) =>
                          html`<li>${action.label}: ${action.description || 'Decline action'}</li>`,
                      )}
                    </ul>
                    <p>
                      Chosen action:
                      ${this.decisionOutcomes.get(record.id)?.label ??
                      (this.injectedHistory ? 'Unavailable in fixture' : 'Open to check')}
                    </p>
                    ${this.renderOutcomeError(record.id)}
                  </section>`
                : record.consumer === 'decision-advice'
                  ? html`<p>Decision context was not saved with this older assessment.</p>`
                  : nothing}
              ${record.consumer === 'failure-triage' && record.subject.run
                ? html`<section>
                    <h4>Run decision association</h4>
                    <p>
                      ${this.decisionOutcomes.get(record.id)?.label ??
                      (this.injectedHistory ? 'Unavailable in fixture' : 'Open to check')}
                    </p>
                    ${this.renderOutcomeError(record.id)}
                    <small
                      >Association records the operator's choice, not whether advice caused
                      it.</small
                    >
                  </section>`
                : nothing}
              ${record.subject.suggestion
                ? html`<section>
                    <h4>${record.subject.suggestion.kind} · operator-supplied context</h4>
                    <p>
                      Admitted as ${record.subject.suggestion.source.classification} ·
                      ${record.subject.suggestion.source.ref}
                    </p>
                    <pre>${record.subject.suggestion.context}</pre>
                    ${record.subject.suggestion.items?.map(
                      (item) =>
                        html`<p>${item.id}: ${item.text}</p>
                          <pre>${item.evidence}</pre>`,
                    )}
                    ${record.subject.suggestion.candidates?.map(
                      (item) => html`<p>${item.id}: ${item.description}</p>`,
                    )}
                    <small
                      >Model suggestions require a human judgment; this input was supplied by the
                      operator, not verified against the PR or run.</small
                    >
                  </section>`
                : nothing}
              ${record.consumer === 'acceptance-evidence' && record.subject.run?.criterion
                ? html`<section>
                    <h4>
                      ${record.subject.run.criterion.id}: ${record.subject.run.criterion.text}
                    </h4>
                    <p>
                      Admitted as ${record.subject.run.admission?.classification ?? 'unknown'} ·
                      ${record.subject.run.admission?.sourceRef ?? 'No source reference'}
                    </p>
                    ${record.subject.run.criterion.evidence.map(
                      (source) =>
                        html`<p>${source.id}</p>
                          <pre>${source.text}</pre>`,
                    )}
                  </section>`
                : nothing}
              ${repeat(
                Object.entries(record.result?.answers ?? {}),
                ([question]) => question,
                ([question, answer]) =>
                  html`<section>
                    <h4>${question}</h4>
                    <pre>${JSON.stringify(answer, null, 2)}</pre>
                    <form
                      data-question=${question}
                      @submit=${(event: SubmitEvent) => {
                        event.preventDefault();
                        const form = event.currentTarget as HTMLFormElement;
                        const data = new FormData(form);
                        void this.feedback(
                          record,
                          question,
                          data.get('verdict') as AssessmentFeedbackVerdict,
                          data.get('used') === 'on',
                          String(data.get('evidence') ?? ''),
                          data.get('correction')
                            ? answer.type === 'boolean'
                              ? data.get('correction') === 'true'
                              : String(data.get('correction'))
                            : undefined,
                        );
                      }}
                    >
                      <label
                        >Assessment accuracy
                        <select name="verdict">
                          <option value="correct">Correct</option>
                          <option value="incorrect">Incorrect</option>
                          <option value="insufficient-context">Insufficient context</option>
                        </select></label
                      >
                      <label
                        >Evidence reference
                        <input
                          name="evidence"
                          required
                          maxlength="500"
                          placeholder="Review or artifact reference"
                      /></label>
                      <label
                        >Corrected answer, required when incorrect
                        <select name="correction">
                          <option value="">No correction</option>
                          ${(answer.type === 'boolean'
                            ? ['true', 'false']
                            : answer.type === 'choice'
                              ? assessmentChoiceOptions(answer)
                              : []
                          ).map((c) => html`<option value=${c}>${c}</option>`)}
                        </select>
                      </label>
                      <label><input name="used" type="checkbox" />I used this advice</label>
                      <button
                        type="submit"
                        ?disabled=${this.busy ||
                        (!this.injectedHistory &&
                          (!this.historyReady || !this.assessmentSummary.ready))}
                      >
                        Save feedback
                      </button>
                    </form>
                  </section>`,
              )}
              <pre>
${JSON.stringify(
                  {
                    id: record.id,
                    policyVersion: record.policyVersion,
                    stateHash: record.result?.stateHash,
                    questionSchemaHash: record.result?.questionSchemaHash,
                    usage: record.result?.usage,
                    feedback: record.feedback,
                  },
                  null,
                  2,
                )}</pre
              >
            </details>
          </article>`,
      )}
      ${this.cursor && !this.selectedId
        ? html`<button data-action="older" @click=${() => this.load(true)} ?disabled=${this.busy}>
            Load older
          </button>`
        : nothing}
    `;
  }
}
