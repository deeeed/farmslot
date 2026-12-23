// What the command bar holds until it is sent, for each farm. It outlives the screen: words whose
// send failed are still there, and a send that finishes late never touches another farm's.
import type { Href } from 'expo-router';
import { useSyncExternalStore } from 'react';
import { create } from 'zustand';

import type { NativeSessionInfo } from '@farmslot/protocol';
import type { TicketRef } from '@farmslot/review-dispatch';

import { getResourceWorkspaceKey, subscribeResourceCache } from '../../lib/resource-cache';

export interface CommandDraft {
  text: string;
  mode: 'chat' | 'idea';
  /** Its message is on the way; the text stays as it is until then. */
  busy: boolean;
  error: string;
  notice?: { text: string; link: string; href: Href };
  /** Tickets picked out of a message. */
  picked?: readonly TicketRef[];
  /** A list of tickets the operator chose to send as words. */
  asMessage: boolean;
  /** A new chat that has not got the text yet. A retry goes there. */
  started?: NativeSessionInfo;
}

const EMPTY: CommandDraft = { text: '', mode: 'chat', busy: false, error: '', asMessage: false };

const useDrafts = create<{ drafts: Readonly<Record<string, CommandDraft>> }>(() => ({
  drafts: {},
}));

export const currentFarm = () => getResourceWorkspaceKey() ?? '';

export function useCurrentFarm(): string {
  return useSyncExternalStore(subscribeResourceCache, currentFarm, currentFarm);
}

export function readDraft(farm: string): CommandDraft {
  return useDrafts.getState().drafts[farm] ?? EMPTY;
}

export function changeDraft(farm: string, change: Partial<CommandDraft>): void {
  useDrafts.setState(({ drafts }) => ({
    drafts: { ...drafts, [farm]: { ...(drafts[farm] ?? EMPTY), ...change } },
  }));
}

export function useCommandDraft(farm: string): CommandDraft {
  return useDrafts(({ drafts }) => drafts[farm] ?? EMPTY);
}
