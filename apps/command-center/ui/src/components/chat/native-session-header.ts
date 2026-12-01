import { html, nothing } from 'lit';

import type { NativeSessionInfo } from '@farmslot/protocol';
import type { NativeWork, ResourceQueryState } from '@farmslot/protocol/client-cache';

import './native-read-status-view.js';
import '../shared/sleek-select.js';

import type { NativeReadStatusRowContext } from './native-read-status-view.js';
import type { NativeWorkerViewTarget } from './native-worker-target.js';

interface NativeSessionHeaderContext {
  worker?: NativeWorkerViewTarget;
  fixedTarget?: boolean;
  sessions: NativeSessionInfo[];
  selectedId: string;
  selectedNodeId: string;
  session?: NativeSessionInfo;
  connected: boolean;
  caughtUp: boolean;
  refreshingHistory?: boolean;
  busy: boolean;
  workspace: boolean;
  workspaceAllowed: boolean;
  taskHistory: boolean;
  fullscreen: boolean;
  toggleFullscreen(): void;
  requestCount: number;
  sessionChoice(session: Pick<NativeSessionInfo, 'id' | 'executionNodeId'>): string;
  select(id: string, node?: string): void;
  readError?: string;
  readErrorCode?: string;
  unavailableSince?: number;
  observedAt?: number;
  historyObservation?: ResourceQueryState<unknown>;
  unsupported?: boolean;
  work?: NativeWork;
  refresh(): void;
  toggleWorkspace(): void;
}

export function renderNativeSessionHeader(ctx: NativeSessionHeaderContext) {
  const session = ctx.session;
  const status: NativeReadStatusRowContext = {
    ...ctx,
    selected: Boolean(ctx.selectedId),
    sessionState: session?.state,
  };
  return html`
    <div class="bar">
      ${ctx.fixedTarget
        ? html`<strong>Co-Pilot</strong><a href="#native">Launch another agent</a>`
        : ctx.worker
          ? html`<strong data-testid="native-worker-label">${ctx.worker.label}</strong>
              <a href=${`#run/${ctx.worker.runId}`}>Task controls</a>`
          : html`<label class="inline"
                >Sessions<sleek-select
                  compact
                  searchable
                  mode="modal"
                  heading="Switch native session"
                  description="Resume an existing session or start a new one."
                  searchPlaceholder="Search sessions by runner, folder, or node…"
                  data-testid="native-session-select"
                  @change=${(e: Event) => {
                    const value = (e.target as HTMLElement & { value: string }).value;
                    const selected = ctx.sessions.find((item) => ctx.sessionChoice(item) === value);
                    if (selected) ctx.select(selected.id, selected.executionNodeId);
                    else if (!value) ctx.select('');
                  }}
                  .value=${ctx.selectedId
                    ? ctx.sessionChoice({ id: ctx.selectedId, executionNodeId: ctx.selectedNodeId })
                    : ''}
                >
                  <option
                    value=""
                    data-subtitle="Start a new native session"
                    .selected=${!ctx.selectedId}
                  >
                    Existing sessions
                  </option>
                  ${ctx.selectedId &&
                  !ctx.sessions.some(
                    (item) =>
                      item.id === ctx.selectedId && item.executionNodeId === ctx.selectedNodeId,
                  )
                    ? html`<option
                        .selected=${true}
                        data-badge="Unavailable"
                        data-badge-tone="fail"
                        value=${ctx.sessionChoice({
                          id: ctx.selectedId,
                          executionNodeId: ctx.selectedNodeId,
                        })}
                      >
                        ${ctx.selectedNodeId} · ${ctx.selectedId.slice(0, 8)} · Unavailable
                      </option>`
                    : nothing}
                  ${ctx.sessions.map(
                    (item) =>
                      html`<option
                        value=${ctx.sessionChoice(item)}
                        data-subtitle=${`${item.cwd} · ${item.executionNodeId} · ${item.profileId ?? 'node default'}`}
                        data-badge=${item.state}
                        data-badge-tone=${item.state === 'idle'
                          ? 'ok'
                          : item.state === 'failed'
                            ? 'fail'
                            : 'accent'}
                        .selected=${item.id === ctx.selectedId &&
                        item.executionNodeId === ctx.selectedNodeId}
                      >
                        ${item.runner} · ${item.model ?? 'default'} · ${item.cwd.split('/').at(-1)}
                        · ${item.executionNodeId} · ${item.profileId ?? 'node default'} ·
                        ${item.id.slice(0, 8)} · ${item.state}
                      </option>`,
                  )}
                </sleek-select></label
              >
              ${session
                ? html`<button
                    data-testid="native-new"
                    ?disabled=${ctx.busy}
                    @click=${() => ctx.select('')}
                  >
                    New session
                  </button>`
                : nothing} `}
      ${session && ctx.workspaceAllowed
        ? html`<button
            aria-pressed=${ctx.workspace}
            data-testid="native-workspace-toggle"
            @click=${ctx.toggleWorkspace}
          >
            ${ctx.workspace ? 'Conversation' : 'Files / Changes'}${ctx.requestCount
              ? ` · ${ctx.requestCount} waiting`
              : ''}
          </button>`
        : nothing}
      <button data-testid="native-fullscreen" @click=${ctx.toggleFullscreen}>
        ${ctx.fullscreen ? 'Exit fullscreen' : 'Fullscreen'}
      </button>
    </div>
    <native-read-status .context=${status}></native-read-status>
  `;
}
