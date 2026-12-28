// What the session watch engine asks of the gateway around it.
import type { QuotaWatchPorts } from './session-watch-quota.js';
import type { WatchRunSnapshot, WatchTriggerPorts } from './session-watch-triggers.js';
import type { StoredSessionWatch, WatchRequester } from './session-watches-store.js';

export type WatchTarget = Pick<
  StoredSessionWatch,
  'executionNodeId' | 'sessionId' | 'ownerPrincipalId'
>;

export interface SessionWatchPorts extends WatchTriggerPorts {
  now(): number;
  sendWake(
    owner: string,
    params: {
      executionNodeId: string;
      sessionId: string;
      commandId: string;
      text: string;
      expectedLastCommandId?: string;
    },
  ): Promise<unknown>;
  /** Tells the session's admitted viewers that its watches changed. */
  publish(target: WatchTarget): void;
  /** Whether a run or PR watch's creator may still read what it watches. Absent: always. */
  canRead?(requester: WatchRequester): boolean;
  /** A session already recorded closed, so its watches are pruned at startup. */
  sessionClosed?(target: WatchTarget): boolean;
  /** Absent: rate-limited chats are not resumed. */
  quota?: QuotaWatchPorts;
}

export interface SessionWatchHooks {
  /** Each committed transition of one run, in order, with the state that write recorded. */
  observeRun?(runId: string, changed: (transition: WatchRunSnapshot) => void): () => void;
  /** A PR snapshot was refreshed by gateway PR monitoring. */
  observePrs?(changed: (repo: string, pr: number) => void): () => void;
}
