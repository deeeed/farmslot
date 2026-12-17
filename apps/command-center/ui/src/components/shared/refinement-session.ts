// Roadmap and backlog refinement sessions: Farmslot Chat or tmux, per the gateway session default.
import { html } from 'lit';

import type {
  RefinementSessionTransportStatus,
  RefinementTransportResult,
  SessionTransport,
  SessionTransportSettings,
  TmuxWorkerRef,
} from '@farmslot/protocol';

import { effectiveSessionTransport } from '../../utils/ui-preferences-storage.js';
import { buildHash, navigateHash } from '../../utils/url-state.js';

import { renderChoiceButtons } from './planning-choice-buttons.js';

const TRANSPORT_LABELS: Record<SessionTransport, string> = {
  native: 'Farmslot Chat',
  tmux: 'CLI Terminal',
};

/** Panel state for a refinement launch; '' follows the gateway default until a person picks. */
export interface RefinementTransportHost {
  _refineTransport: SessionTransport | '';
  readonly _sessionTransportQuery: { state: { data?: SessionTransportSettings } };
}

export function refineTransportParam(host: RefinementTransportHost) {
  return host._refineTransport ? { transport: host._refineTransport } : {};
}

/** The panel status line after a refine request. */
export function refinementResultMessage(
  result: RefinementTransportResult & {
    launched: boolean;
    promptPath: string;
    attachCommand: string;
    runner?: string;
    model?: string;
    safetyTier?: string;
  },
  launch: boolean,
): string {
  const selected = [result.runner, result.model, result.safetyTier].filter(Boolean).join(' ');
  const suffix = selected ? ` (${selected})` : '';
  if (!launch) return `Refinement prompt ready${suffix}: ${result.promptPath}`;
  const verb = result.launched ? 'launched' : 'reopened';
  return result.transport === 'native'
    ? `Refinement chat ${verb}${suffix}`
    : `Refinement terminal ${verb}${suffix}: ${result.attachCommand}`;
}

/** Opens a live refinement: Farmslot Chat in Chat, tmux in Terminal. False when neither is live. */
export function openRefinementSession(
  session: RefinementSessionTransportStatus & { tmuxWorker?: TmuxWorkerRef },
  openTerminal: (worker: TmuxWorkerRef) => void,
): boolean {
  const native = session.transport === 'native' ? session.nativeSession : undefined;
  if (native) {
    const params = new URLSearchParams({
      sessionId: native.sessionId,
      executionNodeId: native.executionNodeId,
    });
    navigateHash(buildHash('chat', params));
    return true;
  }
  if (!session.tmuxWorker) return false;
  openTerminal(session.tmuxWorker);
  return true;
}

/** Existing-session card copy for either transport. */
export function existingRefinementSessionCopy(
  session: RefinementSessionTransportStatus & { tmuxSession: string; tmuxTarget: string },
  itemKind: 'roadmap item' | 'backlog item',
): { detail: string; code: string } {
  const native = session.transport === 'native' ? session.nativeSession : undefined;
  return native
    ? {
        detail: `This ${itemKind} already has a Farmslot Chat refinement. Continuing reopens it.`,
        code: `Farmslot Chat · ${native.sessionId}`,
      }
    : {
        detail: `This ${itemKind} already has a tmux runner. Continuing keeps the conversation context.`,
        code: `${session.tmuxSession} · ${session.tmuxTarget}`,
      };
}

/** Per-launch interface choice for a new refinement, preselected from the gateway default. */
export function renderRefinementTransportField(
  host: RefinementTransportHost & { requestUpdate(): void },
  testId: string,
) {
  const fallback = effectiveSessionTransport(host._sessionTransportQuery.state.data);
  return html`<div class="field full">
    Interface
    ${renderChoiceButtons<SessionTransport>({
      options: ['native', 'tmux'],
      value: host._refineTransport || fallback,
      labels: TRANSPORT_LABELS,
      hints: { [fallback]: 'Default' },
      onSelect: (transport) => {
        host._refineTransport = transport;
        host.requestUpdate();
      },
      testId,
    })}
  </div>`;
}
