import {
  type ChatMessage,
  type InteractiveCardReceipt,
  type InteractiveCardSegment,
  type NativeChatAttachmentRef,
  type NativeCommandReceipt,
  type NativeSessionCatalogResult,
  type NativeSessionEvent,
  type NativeSessionInfo,
  type NativeSessionListResult,
  type NativeSessionLivenessSummary,
  type NativeSessionReadParams,
  type NativeSessionReadResult,
  type RunListRow,
  type TaskProgressStructured,
  viewListField,
  viewToggleMapField,
} from '@farmslot/protocol';
import type { NativeConversationCache, NativeTimelineEntry } from '@farmslot/protocol/client-cache';

import type { ConversationArtifactItem } from '../native-artifacts-drawer.js';
import type { NativeRunStripModel } from '../native-run-progress-model.js';

export type LocalCommand = {
  sessionId: string;
  executionNodeId?: string;
  generation: string;
  commandId: string;
  text: string;
  /** Another client's edit while it waited queued: what a cancel or drop gives back. */
  editedText?: string;
  attachments?: NativeChatAttachmentRef[];
  origin?: 'composer' | 'card';
  /** Kept with the message, so a retry reaches the running turn as the first send would. */
  delivery?: 'steer';
};

/** Replaced cards: card indexes by timeline entry key. */
export type SupersededCards = ReadonlyMap<number, ReadonlySet<number>>;

export type ApprovalPolicy = Pick<NativeSessionInfo, 'approvalMode' | 'approvalModePending'>;

export function sameApprovalPolicy(left: ApprovalPolicy, right: ApprovalPolicy): boolean {
  return (
    left.approvalMode === right.approvalMode &&
    left.approvalModePending === right.approvalModePending
  );
}

export interface ApprovalReplayCheck {
  subscriptionId: string;
  session: NativeSessionInfo;
  error?: string;
}

export interface ApprovalAcknowledgement {
  revision: number;
  subscriptionId?: string;
  observed?: NativeSessionInfo;
  confirmed: NativeSessionInfo;
  refreshRequested?: boolean;
  checkedReplay?: ApprovalReplayCheck;
}

/** Static preview reads that dev harnesses inject in place of the shared resource cache. */
export interface NativeSessionFixture {
  catalog(): Promise<NativeSessionCatalogResult>;
  list(): Promise<NativeSessionListResult>;
  read(params: NativeSessionReadParams): Promise<NativeSessionReadResult>;
  /** A preview that streams: history then follows this conversation cache instead of `read`. */
  conversations?: NativeConversationCache;
}

export interface RecoveredFirstPrompt {
  sessionId: string;
  text: string;
  previous: string;
  visible: string;
}

export interface PreservedLaunchModel {
  executionNodeId: string;
  runner: string;
  model: string;
}

export interface ParsedCardCacheEntry {
  text: string;
  segments: InteractiveCardSegment[];
  messages: Map<number, ChatMessage>;
}

export interface LivenessSummaryCache {
  events: readonly NativeSessionEvent[];
  lastEventAt?: string;
  summary: NativeSessionLivenessSummary | null;
}

export interface ArtifactsCacheEntry {
  entries: readonly NativeTimelineEntry[];
  receipts: ReadonlyMap<string, InteractiveCardReceipt>;
  sessionScope: string;
  extracted: readonly ConversationArtifactItem[];
  commands: readonly NativeCommandReceipt[];
  /** `extracted` with replies still waiting in the host queue applied: what every surface reads. */
  items: readonly ConversationArtifactItem[];
}

export interface RunStripMemoEntry {
  run: RunListRow | undefined;
  progress: TaskProgressStructured | null | undefined;
  expanded: boolean;
  model: NativeRunStripModel | null;
}

export function timelineDistance(timeline: Element): number {
  return timeline.scrollHeight - timeline.scrollTop - timeline.clientHeight;
}

export const disclosureFields = {
  messages: viewListField('messages'),
  files: viewListField('turnFiles'),
  folds: viewToggleMapField('folds'),
};

export function restoredFolds(values: Readonly<Record<string, boolean>>): Map<number, boolean> {
  return new Map(
    Object.entries(values).flatMap(([key, open]) => {
      const value = Number(key);
      return Number.isSafeInteger(value) && value >= 0 ? [[value, open] as const] : [];
    }),
  );
}

export interface QueuedEditState {
  revision: number;
  commandId: string;
  draft: string;
  saving: boolean;
  error: string;
}
