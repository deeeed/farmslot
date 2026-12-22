import type { NodeLinkCommand, NodeLinkCursor, NodeLinkReceipt } from '@farmslot/protocol';

import type { NodeLinkReplay } from './replay.js';
import type { NodeLinkStreamWindow } from './stream-window.js';

export interface ProcessUpdate {
  kind: 'started' | 'output' | 'snapshot';
  stream?: 'stdout' | 'stderr';
  text: string;
  omittedCharacters?: number;
  commandId: string;
  state?: NodeLinkReceipt['state'];
}
/** One command's output on its way to the gateway. */
export interface ProcessStream {
  command: NodeLinkCommand;
  journal: NodeLinkReplay<ProcessUpdate>;
  sent: NodeLinkCursor;
  acknowledged: number;
  window: NodeLinkStreamWindow;
  tail: string;
  omitted: number;
  outputQueue: Promise<void>;
  state?: NodeLinkReceipt['state'];
  settledAt?: number;
  grantRevision?: number;
  grantReleased?: boolean;
  waiters: Array<{ offset: number; resolve(): void; reject(error: unknown): void }>;
}
