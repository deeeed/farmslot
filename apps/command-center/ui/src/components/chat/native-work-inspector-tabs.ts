import { html, nothing, type TemplateResult } from 'lit';

import {
  type DropItem,
  type NativeSessionInfo,
  type NativeSessionObservableWork,
  nativeSessionPrKey,
  type NativeSessionWorkArtifact,
  type NativeSessionWorkArtifactRef,
  type NativeSessionWorkAsk,
  type NativeSessionWorkDetail,
  parseWorkbenchRowKey,
  resolveSessionWorkLinkDrops,
  type WorkbenchEntityDetail,
} from '@farmslot/protocol';
import { formatBytes } from '@farmslot/protocol/format';
import {
  type NativeSessionAnalytics,
  WORK_DIRTY_WORDS,
  WORK_PR_CI,
  workAskOutcome,
  type WorkFact,
  workGitView,
  type WorkHistoryItem,
  workProofView,
  type WorkStepCard,
  workStepCards,
  workTelemetry,
} from '@farmslot/protocol/native-session-models';

import { linkedWorkItems } from './native-linked-work-bar.js';

// The four tabs of the Work Inspector. Each draws what the shared view model already worded.

export interface WorkInspectorData {
  session: NativeSessionInfo;
  work: NativeSessionObservableWork;
  detail?: NativeSessionWorkDetail;
  /** The gateway's links of this chat: PRs with CI, tickets, drops and child sessions. */
  links?: WorkbenchEntityDetail;
  drops?: readonly DropItem[];
  analytics?: NativeSessionAnalytics | null;
  activeToolName?: string;
  now: number;
}

const card = (title: string, body: unknown, testId?: string) =>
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

export function renderProofsTab(
  { work, detail }: WorkInspectorData,
  preview: ArtifactPreview,
): TemplateResult {
  const proof = detail?.proof;
  if (!proof)
    return html`<p class="muted" data-testid="work-no-proof">
      ${work.freshness
        ? 'The evidence is not read yet.'
        : 'No proof yet. The agent adds one with farmslot work prove.'}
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

function renderGit({ detail }: WorkInspectorData) {
  const git = detail?.git;
  if (!git) return card('Branch', html`<div class="muted">Not read yet.</div>`);
  const { signature, ahead, diff, dirty } = workGitView(git);
  const hidden = git.dirtyCount - git.dirtyFiles.length;
  return card(
    'Branch',
    html`<div class="row">
        <span class="mono">${git.branch ?? 'detached HEAD'} @ ${git.headSha.slice(0, 7)}</span>
        <span class="pill" data-testid="work-signature" data-tone=${signature.tone}
          >${signature.label}</span
        >
      </div>
      <div>${ahead}</div>
      ${diff
        ? html`<div class="row" data-testid="work-diffstat">
              <span data-tone="ok">+${diff.added}</span
              ><span data-tone="fail">−${diff.deleted}</span
              ><span class="muted">${diff.files}</span>
            </div>
            ${diff.added + diff.deleted
              ? html`<div class="bar diff" data-tone="ok" aria-hidden="true">
                  <div style=${`width:${diff.addedPercent}%`}></div>
                </div>`
              : nothing}`
        : nothing}
      <div>${dirty}</div>
      ${git.dirtyFiles.length
        ? html`<ul class="mono" data-testid="work-dirty">
            ${git.dirtyFiles.map(
              ({ path, status }) =>
                html`<li class="fact">
                  <span>${path}</span
                  ><span class="muted">${WORK_DIRTY_WORDS[status] ?? status}</span>
                </li>`,
            )}
            ${hidden > 0 ? html`<li class="muted">and ${hidden} more</li>` : nothing}
          </ul>`
        : nothing}`,
    'work-git',
  );
}

export function renderGitTab(data: WorkInspectorData): TemplateResult {
  const { session, links, drops } = data;
  const items = resolveSessionWorkLinkDrops(
    linkedWorkItems(links?.workLinks ?? session.workLinks),
    drops,
    data.now,
  );
  const ci = new Map(links?.prs.map((pr) => [nativeSessionPrKey(pr), pr.ci]));
  const list = (kinds: readonly string[], empty: string) => {
    const rows = items.filter(({ kind }) => kinds.includes(kind));
    if (!rows.length) return html`<div class="muted">${empty}</div>`;
    return html`<ul>
      ${rows.map(({ id, label, href, kind, age }) => {
        const state = kind === 'pr' ? ci.get(id) : undefined;
        const out = href?.startsWith('http');
        return html`<li class="fact">
          <span
            >${href
              ? html`<a
                  href=${href}
                  target=${out ? '_blank' : nothing}
                  rel=${out ? 'noopener' : nothing}
                  >${label}</a
                >`
              : label}</span
          >
          ${state
            ? html`<span
                class="pill"
                data-testid="work-pr-ci"
                data-ci=${state}
                data-tone=${WORK_PR_CI[state].tone}
                >${WORK_PR_CI[state].label}</span
              >`
            : html`<span class="muted">${kind === 'pr' ? 'CI not monitored' : (age ?? '')}</span>`}
        </li>`;
      })}
    </ul>`;
  };
  return html`${renderGit(data)}
  ${card('Pull requests', list(['pr'], 'No linked pull request.'), 'work-prs')}
  ${card('Drops and tickets', list(['drop', 'ticket'], 'None linked.'), 'work-links')}
  ${links?.children.length
    ? card(
        'Child sessions',
        html`<ul>
          ${links.children.map((child) => {
            const ref = parseWorkbenchRowKey(child.key);
            const href =
              ref?.entity === 'native'
                ? `#native?sessionId=${encodeURIComponent(ref.sessionId)}&executionNodeId=${encodeURIComponent(ref.executionNodeId)}`
                : undefined;
            return html`<li class="fact">
              <span>${href ? html`<a href=${href}>${child.title}</a>` : child.title}</span
              ><span class="muted">${child.state}</span>
            </li>`;
          })}
        </ul>`,
        'work-children',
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
            <div class="bar" data-tone=${journal.large ? 'warn' : 'accent'} aria-hidden="true">
              <div style=${`width:${journal.percent}%`}></div>
            </div>
            ${journal.large
              ? html`<div class="muted">
                  A log this large slows the chat down. Continue in a fresh session.
                </div>`
              : nothing}`,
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
