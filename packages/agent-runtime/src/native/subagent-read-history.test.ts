import assert from 'node:assert/strict';
import test from 'node:test';

import {
  Methods,
  type NativeSessionEvent,
  type NativeSessionSubagentReadResult,
} from '@farmslot/protocol';

import { NativeSessionClient } from './client.js';
import { routeNativeSession } from './service.js';
import { event, sessionInfo } from './subagent-read.test-support.js';
import { NativeWorkerHistory, type WorkerEventSource } from './worker-history.js';

/** Events held in one array, by position. */
const workerEventArray =
  (events: readonly NativeSessionEvent[]): WorkerEventSource =>
  (after, end, limit) =>
    events.slice(after, Math.min(after + limit, end));

const CHILD_ONE = '11111111-1111-4111-8111-111111111111';
const CHILD_TWO = '22222222-2222-4222-8222-222222222222';

/** A host that answers worker reads from the real lease/generation history windows. */
class WorkerHistoryClient extends NativeSessionClient {
  constructor(
    private readonly history: NativeWorkerHistory,
    private readonly events: NativeSessionEvent[],
  ) {
    super('/work/repo', 'local');
  }
  override readWorker(
    _owner: string,
    _id: string,
    leaseId: string,
    after?: number,
    limit?: number,
    generation?: string,
  ) {
    return Promise.resolve(
      this.history.read(leaseId, workerEventArray(this.events), [], after, limit, generation),
    );
  }
}

/** One lease that the host resumed into a second generation, one subagent in each. */
function resumedLease(sessionId: string) {
  const history = new NativeWorkerHistory();
  const events: NativeSessionEvent[] = [];
  const info = sessionInfo('antigravity', '/work/repo', sessionId, {
    workerManaged: true,
    workerLeaseId: 'lease',
  });
  const generations: Array<[string, string]> = [
    ['g1', CHILD_ONE],
    ['g2', CHILD_TWO],
  ];
  for (const [generation, child] of generations) {
    history.observe({ info: { ...info, generation } });
    for (const fields of [
      { type: 'subagent.started' as const, subagent: { id: child, childSessionId: child } },
      {
        type: 'tool.started' as const,
        nativeId: `${child}:call_1`,
        tool: { name: 'read_file' },
        data: { subagentId: child },
      },
    ]) {
      const next = { ...event(events.length + 1, fields), sessionId, generation };
      events.push(next);
      history.observe({ event: next });
    }
  }
  const client = new WorkerHistoryClient(history, events);
  return (generation: string, subagentId: string) =>
    routeNativeSession(client, 'owner', Methods.NATIVE_SESSION_SUBAGENT_READ, {
      sessionId,
      worker: { runId: 'run', contextId: 'context', generation, leaseId: 'lease' },
      leaseId: 'lease',
      generation,
      subagentId,
    }) as Promise<NativeSessionSubagentReadResult>;
}

for (const order of [
  ['g2', 'g1'],
  ['g1', 'g2'],
] as const) {
  test(`a resumed lease reads each generation's subagent in its own window (${order.join(' then ')})`, async () => {
    const read = resumedLease(`worker-${order.join('-')}`);
    const expected = { g1: [CHILD_ONE, 2], g2: [CHILD_TWO, 4] } as const;
    for (const generation of order) {
      const [child, sequence] = expected[generation];
      const page = await read(generation, child);
      assert.equal(page.source, 'parent');
      assert.deepEqual(
        page.events.map((item) => item.sequence),
        [sequence],
      );
    }
  });
}
