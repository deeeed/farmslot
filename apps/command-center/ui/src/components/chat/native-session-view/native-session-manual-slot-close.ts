import { css, html, nothing, unsafeCSS } from 'lit';

import {
  Methods,
  type NativeSessionInfo,
  type SlotReleaseManualResult,
  type SlotStatus,
} from '@farmslot/protocol';

import { getState } from '../../../state.js';
import { colors, fonts, radii, shadows, spacing } from '../../../styles/theme-tokens.js';
import { discardDraftAttachments, draftAttachmentsKey } from '../native-draft-attachments-store.js';
import type { NativeSessionApi } from '../native-workspace.js';

import { runSessionAction } from './native-session-view-action-effects.js';
import type { NativeSessionViewState } from './native-session-view-state.js';

export interface ManualSlotClosePromptState {
  slotId: string;
  sessionId: string;
  executionNodeId: string;
  sessionClosed: boolean;
  dirtyDetail?: string;
  busy: boolean;
  error: string;
  /** The closing session's unsent attachments; the view may show another one by the time it closes. */
  draftKey?: string;
}

/** Narrow structural host surface required by the manual-slot close helpers. */
export interface ManualSlotCloseHost {
  session?: NativeSessionInfo;
  worker?: unknown;
  fleetSlotsOverride?: readonly SlotStatus[];
  connected: boolean;
  busy: boolean;
  inputAllowed: boolean;
  error: string;
  manualClosePrompt?: ManualSlotClosePromptState;
  api: NativeSessionApi;
  schedule: (delayMs: number) => void;
}

/**
 * Find the farm slot whose `manualReservation` is backed by `session`.
 * Pure lookup helper shared by runtime UI and unit tests.
 */
export function findManualReservedSlotForSession(
  slots: readonly SlotStatus[] | undefined,
  session: Pick<NativeSessionInfo, 'id' | 'executionNodeId'> | undefined,
): SlotStatus | null {
  if (!slots?.length || !session?.id) return null;
  return (
    slots.find((slot) => {
      const res = slot.manualReservation;
      if (!res || res.sessionId !== session.id) return false;
      return !res.executionNodeId || res.executionNodeId === session.executionNodeId;
    }) ?? null
  );
}

export function resolveReservedSlotForHost(host: ManualSlotCloseHost): SlotStatus | null {
  if (host.worker || !host.session) return null;
  const slots = host.fleetSlotsOverride ?? getState().fleet?.slots;
  return findManualReservedSlotForSession(slots, host.session);
}

async function closeLinkedNativeSession(
  host: ManualSlotCloseHost,
  prompt: ManualSlotClosePromptState,
): Promise<void> {
  if (!host.connected || !host.inputAllowed) {
    throw new Error('Cannot close session while disconnected or read-only');
  }
  host.busy = true;
  host.error = '';
  try {
    await host.api.request(Methods.NATIVE_SESSION_CLOSE, {
      sessionId: prompt.sessionId,
      executionNodeId: prompt.executionNodeId,
    });
    if (prompt.draftKey) discardDraftAttachments(prompt.draftKey);
  } finally {
    host.busy = false;
    host.schedule(0);
  }
}

/**
 * Entry point when the user clicks `Close session` in `native-session-view`.
 * If the session backs a manual slot reservation, opens the explicit prompt-first dialog
 * with `Keep held` as the default action (ADR-076). Otherwise closes immediately.
 */
export async function requestCloseNativeSession(host: NativeSessionViewState): Promise<void>;
export async function requestCloseNativeSession(host: ManualSlotCloseHost): Promise<void>;
export async function requestCloseNativeSession(host: ManualSlotCloseHost): Promise<void> {
  if (!host.session || host.busy || !host.connected || !host.inputAllowed) return;
  const reservedSlot = resolveReservedSlotForHost(host);
  if (!reservedSlot) {
    if ('revision' in host) {
      await runSessionAction(host as NativeSessionViewState, Methods.NATIVE_SESSION_CLOSE);
    } else {
      await closeLinkedNativeSession(host, {
        slotId: '',
        sessionId: host.session.id,
        executionNodeId: host.session.executionNodeId,
        sessionClosed: false,
        busy: false,
        error: '',
      });
    }
    return;
  }
  host.manualClosePrompt = {
    slotId: reservedSlot.slot,
    sessionId: host.session.id,
    executionNodeId: host.session.executionNodeId,
    sessionClosed: false,
    busy: false,
    error: '',
    ...('sessionKey' in host
      ? { draftKey: draftAttachmentsKey(host as NativeSessionViewState, false) }
      : {}),
  };
}

export function cancelManualSlotClose(host: ManualSlotCloseHost): void {
  if (host.manualClosePrompt?.busy) return;
  host.manualClosePrompt = undefined;
}

/** Default choice: close the native session while keeping the slot manually held. */
export async function confirmCloseKeepHeld(host: ManualSlotCloseHost): Promise<void> {
  const prompt = host.manualClosePrompt;
  if (!prompt || prompt.busy) return;
  if (prompt.sessionClosed) {
    host.manualClosePrompt = undefined;
    return;
  }
  host.manualClosePrompt = { ...prompt, busy: true, error: '' };
  try {
    await closeLinkedNativeSession(host, prompt);
    host.manualClosePrompt = undefined;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    host.error = message;
    host.manualClosePrompt = {
      ...prompt,
      busy: false,
      error: message,
    };
  }
}

/** Close the native session and attempt clean manual slot release (`slot.releaseManual`). */
export async function confirmCloseAndRelease(host: ManualSlotCloseHost): Promise<void> {
  const prompt = host.manualClosePrompt;
  if (!prompt || prompt.busy) return;
  host.manualClosePrompt = { ...prompt, busy: true, error: '' };
  let sessionClosed = prompt.sessionClosed;
  try {
    if (!sessionClosed) {
      await closeLinkedNativeSession(host, prompt);
      sessionClosed = true;
    }
    const result = await host.api.request<SlotReleaseManualResult>(Methods.SLOT_RELEASE_MANUAL, {
      slotId: prompt.slotId,
      expectedSessionId: prompt.sessionId,
    });
    if (result.released) {
      host.manualClosePrompt = undefined;
      return;
    }
    if (result.dirty) {
      host.manualClosePrompt = {
        ...prompt,
        sessionClosed,
        busy: false,
        dirtyDetail: result.dirtyDetail || result.reason || 'Workspace has uncommitted changes',
        error: '',
      };
      return;
    }
    host.manualClosePrompt = {
      ...prompt,
      sessionClosed,
      busy: false,
      error: result.reason || `Could not release ${prompt.slotId}`,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    host.error = message;
    host.manualClosePrompt = {
      ...prompt,
      sessionClosed,
      busy: false,
      error: message,
    };
  }
}

/** Delegate a dirty manual slot release to `slot.release` (Park or Reset). */
export async function confirmCloseDelegateRelease(
  host: ManualSlotCloseHost,
  mode: 'park' | 'reset',
): Promise<void> {
  const prompt = host.manualClosePrompt;
  if (!prompt || prompt.busy) return;
  host.manualClosePrompt = { ...prompt, busy: true, error: '' };
  try {
    const result = await host.api.request<SlotReleaseManualResult>(Methods.SLOT_RELEASE_MANUAL, {
      slotId: prompt.slotId,
      expectedSessionId: prompt.sessionId,
      delegateRelease: true,
      ...(mode === 'park' ? { keepWork: true } : { forceReset: true }),
    });
    if (result.released) {
      host.manualClosePrompt = undefined;
      return;
    }
    host.manualClosePrompt = {
      ...prompt,
      busy: false,
      error: result.reason || `Could not release ${prompt.slotId}`,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    host.error = message;
    host.manualClosePrompt = {
      ...prompt,
      busy: false,
      error: message,
    };
  }
}

export const manualSlotCloseStyles = css`
  .manual-slot-holding-pill {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 2px 8px;
    border-radius: 999px;
    background: rgba(99, 102, 241, 0.16);
    border: 1px solid rgba(129, 140, 248, 0.5);
    color: #a5b4fc;
    font-family: ${unsafeCSS(fonts.mono)};
    font-size: 11px;
    font-weight: 600;
  }
  .manual-close-backdrop {
    position: fixed;
    inset: 0;
    background: rgba(0, 0, 0, 0.58);
    display: flex;
    align-items: center;
    justify-content: center;
    z-index: 1300;
    padding: ${unsafeCSS(spacing.lg)};
  }
  .manual-close-dialog {
    width: min(460px, 100%);
    background: ${unsafeCSS(colors.bgSurface)};
    border: 1px solid ${unsafeCSS(colors.bgCardHover)};
    border-radius: ${unsafeCSS(radii.lg)};
    box-shadow: ${unsafeCSS(shadows.card)};
    padding: ${unsafeCSS(spacing.xl)};
    font-family: ${unsafeCSS(fonts.mono)};
    color: ${unsafeCSS(colors.textPrimary)};
  }
  .manual-close-kicker {
    font-size: 10px;
    text-transform: uppercase;
    letter-spacing: 0.6px;
    color: #818cf8;
    margin-bottom: 4px;
  }
  .manual-close-title {
    margin: 0 0 ${unsafeCSS(spacing.sm)} 0;
    font-size: ${unsafeCSS(fonts.sizeMd)};
    font-weight: 700;
  }
  .manual-close-body {
    margin: 0 0 ${unsafeCSS(spacing.lg)} 0;
    font-size: ${unsafeCSS(fonts.sizeXs)};
    color: ${unsafeCSS(colors.textSecondary)};
    line-height: 1.5;
  }
  .manual-close-dirty {
    background: ${unsafeCSS(colors.bgCard)};
    border: 1px solid ${unsafeCSS(colors.statusWarn)}55;
    border-radius: 4px;
    padding: ${unsafeCSS(spacing.sm)} ${unsafeCSS(spacing.md)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
    color: ${unsafeCSS(colors.statusWarn)};
    margin-bottom: ${unsafeCSS(spacing.lg)};
    overflow-wrap: anywhere;
  }
  .manual-close-error {
    color: ${unsafeCSS(colors.statusFail)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
    margin-bottom: ${unsafeCSS(spacing.md)};
  }
  .manual-close-actions {
    display: flex;
    flex-wrap: wrap;
    justify-content: flex-end;
    gap: ${unsafeCSS(spacing.sm)};
  }
  .manual-close-btn {
    padding: 6px 12px;
    border-radius: 4px;
    border: 1px solid ${unsafeCSS(colors.bgCardHover)};
    background: ${unsafeCSS(colors.bgInput)};
    color: ${unsafeCSS(colors.textSecondary)};
    font-family: ${unsafeCSS(fonts.mono)};
    font-size: ${unsafeCSS(fonts.sizeXs)};
    font-weight: 600;
    cursor: pointer;
  }
  .manual-close-btn:hover:not(:disabled) {
    border-color: ${unsafeCSS(colors.accent)};
    color: ${unsafeCSS(colors.textPrimary)};
  }
  .manual-close-btn--default {
    background: ${unsafeCSS(colors.accent)};
    border-color: ${unsafeCSS(colors.accent)};
    color: #fff;
  }
  .manual-close-btn--danger {
    border-color: ${unsafeCSS(colors.statusFail)}88;
    color: ${unsafeCSS(colors.statusFail)};
  }
  .manual-close-btn:disabled {
    opacity: 0.45;
    cursor: not-allowed;
  }
`;

export function renderManualSlotHoldingPill(host: ManualSlotCloseHost) {
  const reserved = resolveReservedSlotForHost(host);
  if (!reserved) return nothing;
  return html`
    <span
      class="manual-slot-holding-pill"
      data-testid="native-manual-slot-pill"
      title="This session holds a manual reservation on ${reserved.slot}, blocking automated dispatch until released."
    >
      Manual hold · ${reserved.slot}
    </span>
  `;
}

export function renderManualSlotCloseDialog(host: ManualSlotCloseHost) {
  const prompt = host.manualClosePrompt;
  if (!prompt) return nothing;
  return html`
    <div
      class="manual-close-backdrop"
      data-testid="native-manual-close-dialog"
      @click=${() => cancelManualSlotClose(host)}
      @keydown=${(e: KeyboardEvent) => {
        if (e.key === 'Escape') cancelManualSlotClose(host);
      }}
    >
      <div
        class="manual-close-dialog"
        role="dialog"
        aria-modal="true"
        aria-label="Close manual session on ${prompt.slotId}"
        @click=${(e: Event) => e.stopPropagation()}
      >
        <div class="manual-close-kicker">Manual Slot Reservation</div>
        <h2 class="manual-close-title">
          ${prompt.dirtyDetail
            ? `Uncommitted changes on ${prompt.slotId}`
            : `Close session on ${prompt.slotId}?`}
        </h2>
        <p class="manual-close-body">
          Keeping <strong>${prompt.slotId}</strong> held preserves your workspace changes, but
          blocks automated dispatch and queues from using this slot until you release it.
        </p>
        ${prompt.dirtyDetail
          ? html`<div class="manual-close-dirty" data-testid="native-close-dirty-detail">
              ${prompt.dirtyDetail}
            </div>`
          : nothing}
        ${prompt.error
          ? html`<div class="manual-close-error" role="alert">${prompt.error}</div>`
          : nothing}
        <div class="manual-close-actions">
          ${!prompt.sessionClosed
            ? html`<button
                type="button"
                class="manual-close-btn"
                data-testid="native-close-cancel"
                ?disabled=${prompt.busy}
                @click=${() => cancelManualSlotClose(host)}
              >
                Cancel
              </button>`
            : nothing}
          <button
            type="button"
            class="manual-close-btn manual-close-btn--default"
            data-testid="native-close-keep-held"
            ?disabled=${prompt.busy}
            @click=${() => void confirmCloseKeepHeld(host)}
          >
            ${prompt.sessionClosed ? 'Keep held (default)' : 'Close & keep held (default)'}
          </button>
          ${prompt.dirtyDetail
            ? html`
                <button
                  type="button"
                  class="manual-close-btn"
                  data-testid="native-close-park-release"
                  ?disabled=${prompt.busy}
                  @click=${() => void confirmCloseDelegateRelease(host, 'park')}
                >
                  Park &amp; release
                </button>
                <button
                  type="button"
                  class="manual-close-btn manual-close-btn--danger"
                  data-testid="native-close-reset-release"
                  ?disabled=${prompt.busy}
                  @click=${() => void confirmCloseDelegateRelease(host, 'reset')}
                >
                  Reset &amp; release
                </button>
              `
            : html`
                <button
                  type="button"
                  class="manual-close-btn"
                  data-testid="native-close-and-release"
                  ?disabled=${prompt.busy}
                  @click=${() => void confirmCloseAndRelease(host)}
                >
                  Close &amp; release slot
                </button>
              `}
        </div>
      </div>
    </div>
  `;
}
