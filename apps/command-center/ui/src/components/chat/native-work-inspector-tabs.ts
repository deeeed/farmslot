import { html, nothing, type TemplateResult } from 'lit';

import {
  type DropItem,
  type NativeSessionInfo,
  type NativeSessionObservableWork,
  type NativeSessionWorkArtifact,
  type NativeSessionWorkArtifactRef,
  type NativeSessionWorkAsk,
  type NativeSessionWorkDetail,
  type NativeWorkspaceChangesResult,
  type SlotStatus,
  type WorkbenchEntityDetail,
} from '@farmslot/protocol';
import { formatBytes } from '@farmslot/protocol/format';
import {
  NATIVE_SESSION_LOG_COST,
  type NativeSessionAnalytics,
  WORK_DROPS_NOTE,
  workAskOutcome,
  type WorkFact,
  type WorkHistoryItem,
  workProofView,
  type WorkStepCard,
  workStepCards,
  workTelemetry,
} from '@farmslot/protocol/native-session-models';

import type { LinkedWorkItem } from './native-linked-work-bar.js';

// Three of the Work Inspector's tabs; Git & PRs has a file of its own. Each draws what the shared
// view model already worded.

export interface WorkInspectorData {
  session: NativeSessionInfo;
  work: NativeSessionObservableWork;
  detail?: NativeSessionWorkDetail;
  /** The gateway's links of this chat: PRs with CI, tickets, drops and child sessions. */
  links?: WorkbenchEntityDetail;
  drops?: readonly DropItem[];
  /** The chat's links with the names of its Drops, and where each opens. */
  items: readonly LinkedWorkItem[];
  /** What changed in the session's folder, by paths its workspace opens. */
  changes?: NativeWorkspaceChangesResult;
  slots?: readonly SlotStatus[];
  slotsFailed?: boolean;
  analytics?: NativeSessionAnalytics | null;
  activeToolName?: string;
  now: number;
}

export const card = (title: string, body: unknown, testId?: string) =>
  html`<section class="card" data-testid=${testId ?? nothing}>
    <h3>${title}</h3>
    ${body}
  </section>`;

const facts = (rows: readonly WorkFact[]) =>
  html`<ul>
    ${rows.map(
      ({ label, value, tone }) =>
        html`<li class="fact"><span>${label}</span><span data-tone=${tone}>${value}</span></li>`,
    )}
  </ul>`;

const clock = (iso: string) => new Date(iso).toLocaleString();

function renderStepBody({ note, window, evidence, files }: WorkStepCard) {
  return html`<div class="step-body" data-testid="work-step-detail">
    ${note ? html`<div>${note}</div>` : nothing}
    ${window
      ? html`<div>
          <h3>Window</h3>
          ${window.startedAt ? clock(window.startedAt) : 'Start not recorded'} –
          ${window.finishedAt ? clock(window.finishedAt) : 'now'}
        </div>`
      : nothing}
    ${evidence.length
      ? html`<div>
          <h3>Results</h3>
          <ul>
            ${evidence.map((line) => html`<li>${line}</li>`)}
          </ul>
        </div>`
      : nothing}
    ${files.length
      ? html`<div>
          <h3>Files</h3>
          <ul class="mono">
            ${files.map((file) => html`<li>${file}</li>`)}
          </ul>
        </div>`
      : nothing}
  </div>`;
}

export function renderStepsTab(
  { work, detail, now }: WorkInspectorData,
  open: ReadonlySet<string>,
  toggle: (id: string) => void,
): TemplateResult {
  const cards = workStepCards(work, detail, now);
  if (!cards.length)
    return html`<p class="muted" data-testid="work-steps-unnamed">
      ${work.total ? 'This unit counts its steps without naming them.' : 'This unit has no plan.'}
      ${work.currentStep ? `Now: ${work.currentStep}` : ''}
    </p>`;
  return html`${cards.map((step) => {
    const expanded = step.expandable && open.has(step.id);
    return html`<section
      class="card step"
      data-testid="work-step"
      data-step=${step.id}
      data-status=${step.status}
    >
      <button
        type="button"
        class="step-head"
        aria-expanded=${step.expandable ? String(expanded) : nothing}
        ?disabled=${!step.expandable}
        @click=${() => toggle(step.id)}
      >
        <span data-tone=${step.tone} aria-hidden="true">${step.mark}</span>
        <span>${step.title}<small>${step.caption}</small></span>
        <span class="muted">${step.duration}</span>
      </button>
      ${expanded ? renderStepBody(step) : nothing}
    </section>`;
  })}`;
}

export interface ArtifactPreview {
  /** The digest whose preview is open. */
  open?: string;
  artifact?: NativeSessionWorkArtifact;
  error?: string;
  toggle(sha256: string): void;
}

function renderPreview({ artifact, error }: ArtifactPreview) {
  if (error) return html`<div data-tone="fail">${error}</div>`;
  if (!artifact) return html`<div class="muted">Loading…</div>`;
  if (artifact.kind === 'image')
    return html`<img
      alt=${artifact.name}
      src=${`data:${artifact.mediaType};base64,${artifact.base64}`}
    />`;
  if (artifact.kind === 'binary')
    return html`<div class="muted">No preview for this kind or size of file.</div>`;
  return html`<pre tabindex="0">${artifact.text || '(empty)'}</pre>
    ${artifact.truncated ? html`<div class="muted">Cut to 64 KB.</div>` : nothing}`;
}

function renderArtifact(ref: NativeSessionWorkArtifactRef, preview: ArtifactPreview) {
  const open = preview.open === ref.sha256;
  return html`<div class="fact">
      <span class="mono">${ref.name}</span><span class="muted">${formatBytes(ref.bytes)}</span>
      <button
        type="button"
        data-testid="work-artifact-open"
        aria-expanded=${String(open)}
        aria-label=${`${open ? 'Close' : 'Open'} ${ref.name}`}
        @click=${() => preview.toggle(ref.sha256)}
      >
        ${open ? 'Close' : 'Open'}
      </button>
    </div>
    ${open
      ? html`<div data-testid="work-artifact-preview">${renderPreview(preview)}</div>`
      : nothing}`;
}

/** A link that leaves for the web, or for another view of this app. */
export const itemLink = ({ href, label }: Pick<LinkedWorkItem, 'href' | 'label'>) => {
  const out = href?.startsWith('http');
  return href
    ? html`<a href=${href} target=${out ? '_blank' : nothing} rel=${out ? 'noopener' : nothing}
        >${label}</a
      >`
    : html`${label}`;
};

/** Drops say what a session attached, so they never stand among what the node checked. */
function renderDrops(items: readonly LinkedWorkItem[]) {
  const drops = items.filter(({ kind }) => kind === 'drop');
  if (!drops.length) return nothing;
  return card(
    `Attached Drops (${drops.length})`,
    html`<div class="muted">${WORK_DROPS_NOTE}</div>
      <ul>
        ${drops.map(
          (drop) =>
            html`<li class="fact">
              <span>${itemLink(drop)}</span
              ><span class="muted">${[drop.badge, drop.age].filter(Boolean).join(' · ')}</span>
            </li>`,
        )}
      </ul>`,
    'work-drops',
  );
}

export function renderProofsTab(data: WorkInspectorData, preview: ArtifactPreview): TemplateResult {
  const drops = renderDrops(data.items);
  return html`${renderNodeProof(data, preview, drops !== nothing)}${drops}`;
}

function renderNodeProof(
  { work, detail }: WorkInspectorData,
  preview: ArtifactPreview,
  hasDrops: boolean,
): TemplateResult {
  const proof = detail?.proof;
  if (!proof)
    return html`<p class="muted" data-testid="work-no-proof">
      ${work.freshness
        ? 'The evidence is not read yet.'
        : `${hasDrops ? 'Nothing checked by the node' : 'No proof'} yet. The agent adds it with farmslot work prove.`}
    </p>`;
  const { binding, nodeChecks, reported, reasons } = workProofView(work, detail, proof);
  const { run } = proof;
  return html`<section
      class="card"
      data-testid="work-proof-binding"
      data-freshness=${work.freshness ?? ''}
    >
      <strong data-tone=${binding.tone}>${binding.title}</strong>
      <div>${binding.text}</div>
      ${reasons.map((reason) => html`<div class="muted">${reason}</div>`)}
    </section>
    ${nodeChecks.length
      ? card('Checked by this node', facts(nodeChecks), 'work-node-checks')
      : nothing}
    ${reported.length
      ? card('Reported by the agent', facts(reported), 'work-reported-checks')
      : nothing}
    ${run
      ? card(
          'Command and evidence',
          html`<pre>${run.command}</pre>
            <div class="muted">
              ${run.signal ? `Ended by ${run.signal}` : `Exit code ${String(run.exitCode)}`} · on
              ${run.headSha.slice(0, 7)}${run.dirty ? ' with uncommitted changes' : ''}
            </div>
            ${[run.log, ...run.attachments].map((ref) => renderArtifact(ref, preview))}`,
          'work-run',
        )
      : nothing}`;
}

export function renderAskOptions({ options, chosen }: NativeSessionWorkAsk) {
  return options.length
    ? html`<ul class="options">
        ${options.map(({ key, label }) => html`<li ?data-chosen=${key === chosen}>${label}</li>`)}
      </ul>`
    : nothing;
}

export function renderHealthTab(
  { session, detail, analytics, activeToolName, now }: WorkInspectorData,
  rollOver: (() => void) | undefined,
): TemplateResult {
  const { tiles, journal } = workTelemetry({ session, analytics, activeToolName, now });
  const asks = detail?.asks ?? [];
  return html`<div class="tiles" data-testid="work-telemetry">
      ${tiles.map(
        ({ label, value, tone }) =>
          html`<div class="card">
            <span class="muted">${label}</span
            ><strong data-tone=${tone === 'accent' ? tone : nothing}>${value}</strong>
          </div>`,
      )}
    </div>
    ${journal
      ? card(
          'Session log',
          html`<div class="row">
              <span data-tone=${journal.large ? 'warn' : 'muted'}>${journal.label}</span>
              ${journal.large && rollOver
                ? html`<button type="button" data-testid="work-roll-over" @click=${rollOver}>
                    Replace session
                  </button>`
                : nothing}
            </div>
            ${journal.large ? html`<div class="muted">${NATIVE_SESSION_LOG_COST}</div>` : nothing}`,
          'work-journal-card',
        )
      : nothing}
    ${card(
      'Decisions',
      asks.length
        ? [...asks].reverse().map(
            (ask) =>
              html`<div class="ask-entry" data-testid="work-ask-entry" data-status=${ask.status}>
                <div>${ask.prompt}</div>
                ${renderAskOptions(ask)}
                <div data-tone=${ask.status === 'open' ? 'warn' : 'muted'}>
                  ${workAskOutcome(ask)}
                </div>
                <small class="muted">${clock(ask.at)}</small>
              </div>`,
          )
        : html`<div class="muted">No question was asked.</div>`,
      'work-asks',
    )}`;
}

/** Every unit of the chat, one press each; the arrow keys walk through them. */
export function renderWorkHistory(items: readonly WorkHistoryItem[], pick: (id: string) => void) {
  if (!items.length) return nothing;
  return html`<div
    class="history"
    role="group"
    aria-label="Work units of this chat"
    data-testid="work-history"
    @keydown=${(event: KeyboardEvent) => {
      const step = { ArrowDown: 1, ArrowUp: -1 }[event.key];
      if (!step) return;
      event.preventDefault();
      const from = items.findIndex(({ selected }) => selected);
      pick(items[(from + step + items.length) % items.length]!.id);
    }}
  >
    ${items.map(
      (item) =>
        html`<button
          type="button"
          data-testid="work-history-unit"
          aria-pressed=${String(item.selected)}
          @click=${() => pick(item.id)}
        >
          <span class="history-title">${item.title}</span>
          <small class="muted">${item.current ? 'Current' : ''} ${item.counts}</small>
          <small data-tone=${item.tone}>${item.stateLabel}</small>
        </button>`,
    )}
  </div>`;
}
