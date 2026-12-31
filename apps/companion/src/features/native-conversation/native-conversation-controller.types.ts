import AsyncStorage from '@react-native-async-storage/async-storage';
import type { MutableRefObject } from 'react';

import type {
  NativeChatAttachmentRef,
  NativeCommandReceipt,
  NativeSessionEvent,
  NativeSessionSendParams,
} from '@farmslot/protocol';
import type {
  NativeConversationState,
  NativeTimelineEntry,
  NativeTimelineRow,
} from '@farmslot/protocol/client-cache';

import type { ConversationDraftRequest } from '../../lib/native-conversation';
import {
  createInteractiveCardReceiptStore,
  createNativeConversationStorage,
} from '../../lib/native-conversation-storage';
import type { WorkspaceAccess } from '../../lib/workspace-access';
import type { useConnectionStore } from '../../store/connection';

export interface NativeConversationParams {
  sessionId?: string;
  executionNodeId?: string;
  runId?: string;
  contextId?: string;
  leaseId?: string;
  generation?: string;
  draft?: string;
  draftRequest?: ConversationDraftRequest;
  consumeSharedIntake?: boolean;
  prefillCwd?: string;
  prefillRunner?: string;
  prefillModel?: string;
}

export type NativeCardSendOutcome =
  | { status: 'submitted' }
  /** `delivered` tells later whether this very command reached the agent. */
  | { status: 'queued'; commandId: string; delivered?: Promise<boolean> }
  | { status: 'failed' };

export type ConversationSnapshot = NonNullable<NativeConversationState['data']>;

export type PendingCommand = NativeSessionSendParams & {
  generation: string;
  attachmentRefs?: NativeChatAttachmentRef[];
  origin?: 'composer' | 'card';
  /** A voice clip holds this text and sends it again, so a dropped one does not join the draft. */
  voiceClip?: true;
  /** What another client changed the queued text to. Settled receipts no longer carry it. */
  editedText?: string;
};

/** The last timeline built for a conversation, so the next one can reuse its unchanged parts. */
export interface NativeTimelineMemo {
  session?: string;
  entries?: NativeTimelineEntry[];
  rows?: NativeTimelineRow[];
}

export type ConnectionState = ReturnType<typeof useConnectionStore.getState>;
export type GatewayClient = ConnectionState['client'];

export interface ConversationConnectionContext {
  client: GatewayClient;
  connection: ConnectionState['status'];
  heldConnected: boolean;
  profile: ConnectionState['activeProfileId'];
  gatewayUrl: ConnectionState['gatewayUrl'];
  principalId: ConnectionState['principalId'];
  access: WorkspaceAccess;
  authorityEpoch: ConnectionState['authorityEpoch'];
  generation: number | undefined;
}

export type PersistControlsFn = (
  text: string,
  answered: string[],
  debounced?: boolean,
) => Promise<void>;

export type AssertControlsFn = (history?: 'exact' | 'current') => void;

export type MutateFn = (
  action: () => Promise<void>,
  history?: 'exact' | 'current',
) => Promise<void>;

export interface ConversationSharedRefs {
  alive: MutableRefObject<boolean>;
  mutation: MutableRefObject<boolean>;
  currentStorageKey: MutableRefObject<string>;
  refreshRef: MutableRefObject<() => Promise<void>>;
  /** Reopens the cards whose replies these messages were: the host will not have them. */
  reopenCardsRef: MutableRefObject<(undelivered: readonly PendingCommand[]) => void>;
}

export const NO_EVENTS: NativeSessionEvent[] = [];
export const NO_REQUESTS: NativeSessionEvent[] = [];
export const NO_COMMANDS: NativeCommandReceipt[] = [];

export const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

export const conversationStorage = createNativeConversationStorage(AsyncStorage);
export const cardReceiptStore = createInteractiveCardReceiptStore(AsyncStorage);
