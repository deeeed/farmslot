import { html, nothing, type TemplateResult } from 'lit';

import type { NativeProfileInfo, NativeSessionInfo } from '@farmslot/protocol';
import { formatBytes } from '@farmslot/protocol/format';
import {
  canRollOverNativeSession,
  describeNativeSessionRollover,
  listedNativeSession,
  type NativeSessionHealthEvaluation,
  type NativeSessionRollover,
  type NativeSessionRolloverTarget,
  planNativeSessionRollover,
  recentHandoverMessages,
  runNativeSessionRollover,
  StaleNativeSessionRolloverError,
} from '@farmslot/protocol/native-session-models';
import {
  nativeContinuePicker,
  nativeNodeSupportsProfiles,
  nativeRolloverTarget,
  type ReviewDispatchViewModel,
} from '@farmslot/review-dispatch';

import '../shared/review-dispatch-picker.js';
import './native-profiles.js';

import type { NativeSessionViewState } from './native-session-view/native-session-view-state.js';
import type { NativeProfileSelection } from './native-profiles.js';
import { isCopilotNativeSession } from './native-session-header.js';
import { closeSessionHealthDetails } from './native-session-health-banner.js';

const ROLLOVER_STYLE = html`<style>
  .session-rollover {
    flex-shrink: 0;
    margin: 4px 10px 6px;
    padding: 8px 10px;
    border-radius: 6px;
    border: 1px solid rgba(245, 158, 11, 0.45);
    background: var(--bg-surface, #18181b);
    font-size: 12px;
    line-height: 1.45;
    max-height: 50vh;
    overflow: auto;
  }
  .session-rollover:focus {
    outline: none;
  }
  .session-rollover-target {
    margin-top: 2px;
    color: var(--text-secondary, #a1a1aa);
    overflow-wrap: anywhere;
  }
  .session-rollover ul {
    margin: 6px 0;
    padding-left: 16px;
  }
  .session-rollover-continue {
    display: grid;
    gap: 8px;
    margin: 8px 0;
  }
  .session-rollover-error {
    margin: 6px 0;
    color: #ef4444;
    overflow-wrap: anywhere;
  }
  .session-rollover-actions {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
  }
  .session-rollover-actions button {
    font-size: 11px;
    padding: 3px 8px;
  }
</style>`;

export type SessionRolloverHost = Pick<
  NativeSessionViewState,
  | 'worker'
  | 'fixedTarget'
  | 'compact'
  | 'copilotTarget'
  | 'connected'
  | 'historyCurrent'
  | 'inventoryCurrent'
  | 'session'
  | 'sessions'
  | 'selectedId'
  | 'selectedNodeId'
  | 'storageScope'
  | 'isConnected'
  | 'catalog'
  | 'timeline'
  | 'selectRouted'
  | 'refreshSessions'
  | 'requestUpdate'
  | 'updateComplete'
  | 'renderRoot'
> & { api: Pick<NativeSessionViewState['api'], 'request'> };

interface RolloverState {
  running: boolean;
  error: string;
  /** Set by the first attempt and kept for the next, so a retry reuses its successor. */
  rollover?: NativeSessionRollover;
}

/** Rollovers by session run, shared by every view of it: a resumed session starts afresh. Ephemeral: never in the URL. */
const rollovers = new Map<string, RolloverState>();
/** Another runner to continue in, while the reader chooses it. */
interface Continuation {
  picker: ReviewDispatchViewModel;
  profile?: NativeProfileInfo;
  profileReady: boolean;
}
const continuations = new WeakMap<SessionRolloverHost, Continuation>();

/** The session each view asks about. */
const openPanels = new WeakMap<SessionRolloverHost, string>();

const keyOf = (host: SessionRolloverHost, session: NativeSessionInfo) =>
  `${host.storageScope}:${session.executionNodeId}:${session.id}:${session.generation}`;

/** The Co-Pilot rolls itself over, and a worker belongs to its run. */
function offersRollover(host: SessionRolloverHost, session: NativeSessionInfo): boolean {
  return (
    !host.worker &&
    !host.fixedTarget &&
    !host.compact &&
    !isCopilotNativeSession(session, host.copilotTarget) &&
    canRollOverNativeSession(session)
  );
}

/** Opens the rollover panel, or undefined for a session that cannot roll over from this view. */
export function sessionRolloverAction(
  host: SessionRolloverHost,
  session: NativeSessionInfo,
): (() => void) | undefined {
  return offersRollover(host, session) ? () => openSessionRollover(host, session) : undefined;
}

export function openSessionRollover(host: SessionRolloverHost, session: NativeSessionInfo): void {
  // Two half-height panels would push the confirmation off a short screen.
  closeSessionHealthDetails(host);
  openPanels.set(host, keyOf(host, session));
  continuations.delete(host);
  host.requestUpdate();
  void host.updateComplete.then(() =>
    host.renderRoot.querySelector<HTMLElement>('[data-testid="native-session-rollover"]')?.focus(),
  );
}

function continueElsewhere(host: SessionRolloverHost, session: NativeSessionInfo): void {
  const picker = nativeContinuePicker(host.catalog?.runners ?? [], session);
  // An attempt that began goes on with the target it has.
  if (!picker || rollovers.get(keyOf(host, session))?.rollover) return;
  continuations.set(host, {
    picker,
    // Where the node has no profiles nothing reports back, and its own account is the only one.
    profileReady: !nativeNodeSupportsProfiles(host.catalog, session.executionNodeId),
  });
  host.requestUpdate();
}

/** Opens the panel on the choice of another runner; undefined where there is none to continue in. */
export function openSessionContinuation(
  host: SessionRolloverHost,
  session: NativeSessionInfo,
): (() => void) | undefined {
  if (!offersRollover(host, session) || !nativeContinuePicker(host.catalog?.runners ?? [], session))
    return undefined;
  return () => {
    openSessionRollover(host, session);
    continueElsewhere(host, session);
  };
}

/** The picked target, or undefined while the choice is incomplete. */
function continuationTarget(
  host: SessionRolloverHost,
  { picker, profile, profileReady }: Continuation,
): NativeSessionRolloverTarget | undefined {
  const { selection } = picker;
  if (!selection || !picker.valid || !profileReady) return undefined;
  // The profile list reloads for a new runner; until then its choice is the previous runner's.
  if (profile && profile.runner !== selection.runner) return undefined;
  return nativeRolloverTarget(
    host.catalog?.runners ?? [],
    selection,
    profile && { profileId: profile.id, accountContextId: profile.accountContextId },
  );
}

/** "Replace session", led by the journal size when the alert it sits in shows another reason first. */
export function renderSessionRolloverButton(
  host: SessionRolloverHost,
  session: NativeSessionInfo,
  evaluation?: NativeSessionHealthEvaluation,
): TemplateResult | typeof nothing {
  if (!offersRollover(host, session)) return nothing;
  const journal = evaluation?.signals.find((entry) => entry.kind === 'journal');
  const hidden = journal && evaluation?.signals[0] !== journal;
  return html`<button
    type="button"
    data-testid="native-session-rollover-open"
    title=${journal
      ? `Session log is ${formatBytes(journal.value)}. Continue in a fresh session and close this one.`
      : 'Continue in a fresh session and close this one.'}
    @click=${() => openSessionRollover(host, session)}
  >
    ${hidden ? `${formatBytes(journal.value)} log · ` : ''}Replace session
  </button>`;
}

const targetChosen = (host: SessionRolloverHost): boolean => {
  const continuation = continuations.get(host);
  return !continuation || Boolean(continuationTarget(host, continuation));
};

/**
 * A first attempt needs the session as it is now, and the inventory that names its parent and its
 * lanes; a retry only needs the gateway.
 */
const canRun = (
  host: SessionRolloverHost,
  session: NativeSessionInfo,
  state: RolloverState | undefined,
): boolean =>
  !state?.running &&
  host.connected &&
  (Boolean(state?.rollover) || targetChosen(host)) &&
  (Boolean(state?.rollover) ||
    (host.historyCurrent && Boolean(listedNativeSession(session, host.sessions))));

/**
 * The session as the gateway has it now: the open conversation, else its inventory row. A view that
 * left the page or lost the gateway follows neither.
 */
function currentSession(host: SessionRolloverHost, session: NativeSessionInfo) {
  if (!host.isConnected || !host.connected) return undefined;
  const open = host.historyCurrent && host.session && listedNativeSession(session, [host.session]);
  return open || (host.inventoryCurrent ? listedNativeSession(session, host.sessions) : undefined);
}

/** The end of the conversation on screen; a view that moved on holds another one. */
const openMessages = (host: SessionRolloverHost, session: NativeSessionInfo) =>
  host.session && listedNativeSession(session, [host.session])
    ? recentHandoverMessages(host.timeline())
    : [];

async function runRollover(host: SessionRolloverHost, session: NativeSessionInfo): Promise<void> {
  const key = keyOf(host, session);
  const state = rollovers.get(key) ?? { running: false, error: '' };
  if (!canRun(host, session, state)) return;
  rollovers.set(key, state);
  state.running = true;
  state.error = '';
  host.requestUpdate();
  const newId = () => crypto.randomUUID();
  try {
    const continuation = continuations.get(host);
    state.rollover ??= planNativeSessionRollover(session, host.sessions, newId, Date.now(), {
      target: continuation && continuationTarget(host, continuation),
      messages: openMessages(host, session),
    });
    const successor = await runNativeSessionRollover(state.rollover, {
      request: (method, params) => host.api.request(method, params),
      newId,
      current: () => currentSession(host, session),
      wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    });
    rollovers.delete(key);
    showSuccessor(host, session, successor);
  } catch (error) {
    if (error instanceof StaleNativeSessionRolloverError) state.rollover = undefined;
    state.error = error instanceof Error ? error.message : String(error);
  } finally {
    state.running = false;
    host.requestUpdate();
  }
}

/** Opens the successor, unless the reader has moved on to another conversation meanwhile. */
function showSuccessor(
  host: SessionRolloverHost,
  session: NativeSessionInfo,
  successor: NativeSessionInfo,
): void {
  // A view that left the page or the account must not load anything again.
  if (!host.isConnected || openPanels.get(host) !== keyOf(host, session)) return;
  openPanels.delete(host);
  if (host.selectedId === session.id && host.selectedNodeId === session.executionNodeId)
    host.selectRouted(successor.id, successor.executionNodeId);
  void host.refreshSessions();
}

function renderActions(
  host: SessionRolloverHost,
  session: NativeSessionInfo,
  state: RolloverState | undefined,
): TemplateResult {
  const running = Boolean(state?.running);
  const ready = state?.rollover?.successor;
  return html`<div class="session-rollover-actions">
    <button
      type="button"
      class="primary"
      data-testid="native-session-rollover-confirm"
      ?disabled=${!canRun(host, session, state)}
      @click=${() => void runRollover(host, session)}
    >
      ${running
        ? 'Replacing…'
        : state?.error
          ? 'Retry'
          : continuations.has(host)
            ? 'Continue there'
            : 'Replace session'}
    </button>
    ${ready && !running
      ? html`<button
          type="button"
          data-testid="native-session-rollover-open-successor"
          @click=${() => showSuccessor(host, session, ready)}
        >
          Open new session
        </button>`
      : nothing}
    <button
      type="button"
      data-testid="native-session-rollover-cancel"
      ?disabled=${running}
      @click=${() => {
        // With the old session closed, the new one is the only place left to go.
        if (ready && state?.rollover?.sourceClosed) return showSuccessor(host, session, ready);
        openPanels.delete(host);
        host.requestUpdate();
      }}
    >
      ${state?.error ? 'Close' : 'Cancel'}
    </button>
  </div>`;
}

/** Where the session goes: a started plan's target, whatever the panel was reopened on since. */
function shownTarget(
  host: SessionRolloverHost,
  rollover: NativeSessionRollover | undefined,
): NativeSessionRolloverTarget | undefined {
  if (rollover) return rollover.target;
  const continuation = continuations.get(host);
  if (!continuation?.picker.selection) return undefined;
  return (
    continuationTarget(host, continuation) ??
    nativeRolloverTarget(host.catalog?.runners ?? [], continuation.picker.selection)
  );
}

/** The runner, model, effort and account to continue with, or the way to choose them. */
function renderContinuation(
  host: SessionRolloverHost,
  session: NativeSessionInfo,
  state: RolloverState | undefined,
): TemplateResult | typeof nothing {
  const continuation = continuations.get(host);
  // Once an attempt began, its plan holds the target.
  const fixed = Boolean(state?.rollover);
  if (!continuation) {
    if (fixed || !nativeContinuePicker(host.catalog?.runners ?? [], session)) return nothing;
    return html`<div class="session-rollover-actions">
      <button
        type="button"
        data-testid="native-session-rollover-elsewhere"
        @click=${() => continueElsewhere(host, session)}
      >
        Continue in another runner
      </button>
    </div>`;
  }
  const { picker } = continuation;
  return html`<div class="session-rollover-continue" data-testid="native-session-rollover-target">
    <review-dispatch-picker
      .viewModel=${picker}
      .discover=${false}
      .disabled=${fixed}
      @review-dispatch-change=${() => host.requestUpdate()}
    ></review-dispatch-picker>
    ${nativeNodeSupportsProfiles(host.catalog, session.executionNodeId)
      ? html`<native-profiles
          .api=${host.api}
          .executionNodeId=${session.executionNodeId}
          .runner=${picker.selection?.runner ?? ''}
          .runnerOnly=${true}
          .disabled=${fixed || !host.connected}
          @native-profile-change=${({ detail }: CustomEvent<NativeProfileSelection>) => {
            continuation.profile = detail.profile;
            continuation.profileReady = detail.ready;
            host.requestUpdate();
          }}
        ></native-profiles>`
      : nothing}
  </div>`;
}

/** The confirmation for the session on screen, with its progress and any error. */
export function renderSessionRolloverPanel(
  host: SessionRolloverHost,
  session: NativeSessionInfo | undefined,
): TemplateResult | typeof nothing {
  if (!session) return nothing;
  const key = keyOf(host, session);
  if (openPanels.get(host) !== key) return nothing;
  const state = rollovers.get(key);
  // Once an attempt began the source may be closing or closed, and what is left still shows here.
  if (!state?.rollover && !offersRollover(host, session)) return nothing;
  const target = shownTarget(host, state?.rollover);
  const summary = describeNativeSessionRollover(
    state?.rollover?.source ?? session,
    host.sessions,
    target,
  );
  return html`${ROLLOVER_STYLE}
    <section
      class="session-rollover"
      data-testid="native-session-rollover"
      aria-label=${target ? 'Continue in another runner' : 'Replace session'}
      tabindex="-1"
    >
      <strong>${summary.title}</strong>
      <div class="session-rollover-target">
        ${summary.target}${summary.journal ? ` · ${summary.journal} log` : ''}
      </div>
      ${renderContinuation(host, session, state)}
      <ul>
        ${summary.consequences.map((line) => html`<li>${line}</li>`)}
      </ul>
      ${state?.error
        ? html`<div
            class="session-rollover-error"
            role="alert"
            data-testid="native-session-rollover-error"
          >
            ${state.error}
          </div>`
        : nothing}
      ${renderActions(host, session, state)}
    </section>`;
}
