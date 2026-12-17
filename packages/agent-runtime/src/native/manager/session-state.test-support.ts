import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { NativeSessionEvent, NativeSessionInfo } from '@farmslot/protocol';

import { NativeAttachmentStore } from '../attachments.js';

import type { JournalEntry, ManagerState } from './types.js';

export const OWNER = 'owner-1';

export function makeState(root = mkdtempSync(join(tmpdir(), 'farmslot-bounded-'))): ManagerState {
  return {
    root,
    executionNodeId: 'local',
    sessions: new Map(),
    waitingSessions: new Set(),
    attachments: new NativeAttachmentStore(root),
    conversationGeneration: 'host-gen-1',
    processObservations: new Map(),
    delivering: new Map(),
    persisted: new WeakMap(),
    archived: new WeakSet(),
    dormant: new WeakMap(),
    hydrated: new Set(),
    upgradePrepared: false,
    pendingAdmissions: 0,
    scheduleQueuedInput: () => {},
  };
}

export function makeInfo(
  id: string,
  overrides: Partial<NativeSessionInfo> = {},
): NativeSessionInfo {
  return {
    id,
    generation: 'gen-1',
    hostPid: process.pid,
    runner: 'codex',
    nativeSessionId: `native-${id}`,
    nativeSessionHasInput: true,
    ownerPrincipalId: OWNER,
    executionNodeId: 'local',
    accountContextId: 'account-1',
    cwd: '/tmp/workspace',
    executable: '/bin/false',
    version: '1.0.0',
    mode: 'default',
    accountMode: 'native',
    state: 'idle',
    capabilities: {
      modes: ['default'],
      streaming: true,
      tools: true,
      approvals: true,
      questions: true,
      interrupt: true,
      resume: true,
    },
    ...overrides,
  };
}

export function textEvent(id: string, sequence: number, text = `delta ${sequence}`) {
  return {
    sessionId: id,
    generation: 'gen-1',
    sequence,
    at: '2026-12-17T00:00:00.000Z',
    type: 'text.delta',
    text,
  } satisfies NativeSessionEvent;
}

/** A journal as a host writes it: identity first, then `count` events. */
export function writeJournal(
  state: ManagerState,
  info: NativeSessionInfo,
  count: number,
  event: (sequence: number) => NativeSessionEvent = (sequence) => textEvent(info.id, sequence),
): string {
  const path = join(state.root, `${info.id}.journal`);
  const lines: string[] = [JSON.stringify({ info, context: {} } satisfies JournalEntry)];
  for (let sequence = 1; sequence <= count; sequence++)
    lines.push(JSON.stringify({ event: event(sequence) } satisfies JournalEntry));
  writeFileSync(path, `${lines.join('\n')}\n`, { mode: 0o600 });
  return path;
}
