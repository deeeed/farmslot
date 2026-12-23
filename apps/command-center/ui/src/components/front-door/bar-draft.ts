// What the Command Bar holds until it is sent. Home's bar and the one over other pages show the same
// one, so closing a bar while its message is on the way neither sends it twice nor drops it.
import type { NativeSessionInfo } from '@farmslot/protocol';

import { getResourceWorkspaceKey } from '../../resource-cache.js';

import type { TicketRef } from './command-bar-model.js';

export interface BarDraft {
  readonly farm: string;
  text: string;
  /** Its message is on the way; the text stays as it is until then. */
  busy: boolean;
  error: string;
  notice?: { text: string; href: string; link: string };
  /** Tickets picked out of a message. */
  picked?: readonly TicketRef[];
  /** A new chat that started without this text. It gets the text until another one is asked for. */
  started?: NativeSessionInfo;
  /** A pasted list the operator chose to send as words. */
  asMessage: boolean;
}

const newDraft = (): BarDraft => ({
  farm: getResourceWorkspaceKey() ?? '',
  text: '',
  busy: false,
  error: '',
  asMessage: false,
});

let draft = newDraft();
const listeners = new Set<() => void>();

export function subscribeDraft(listener: () => void): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

/** This farm's draft. Another farm's is never shown, nor changed by a send that finishes late. */
export function currentDraft(): Readonly<BarDraft> {
  if (draft.farm !== (getResourceWorkspaceKey() ?? '')) draft = newDraft();
  return draft;
}

export function updateDraft(of: Readonly<BarDraft>, change: Partial<Omit<BarDraft, 'farm'>>): void {
  Object.assign(of, change);
  listeners.forEach((listener) => listener());
}
