import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  Methods,
  type NativeSessionEvent,
  type NativeSessionInfo,
  type NativeSessionReadResult,
  type NativeSessionSubagentReadResult,
} from '@farmslot/protocol';

import { NativeSessionClient } from './client.js';
import { routeNativeSession } from './service.js';

/** A host whose only answer is this session's journal, paged as `read` pages it. */
export class JournalClient extends NativeSessionClient {
  reads = 0;
  constructor(
    private readonly session: NativeSessionInfo,
    readonly events: NativeSessionEvent[],
  ) {
    super(session.cwd, 'local');
  }
  override read(_owner: string, _id: string, after = 0, limit = 100) {
    this.reads += 1;
    const events = this.events.filter((item) => item.sequence > after).slice(0, limit);
    const cursor = events.at(-1)?.sequence ?? after;
    return Promise.resolve<NativeSessionReadResult>({
      session: this.session,
      events,
      cursor,
      hasMore: this.events.some((item) => item.sequence > cursor),
      commands: [],
      pendingRequests: [],
    });
  }
}

export function sessionInfo(
  runner: string,
  cwd: string,
  id: string,
  fields: Partial<NativeSessionInfo> = {},
): NativeSessionInfo {
  return {
    id,
    generation: 'g',
    hostPid: 0,
    runner,
    nativeSessionId: `native-${id}`,
    ownerPrincipalId: 'owner',
    executionNodeId: 'local',
    accountContextId: 'owner',
    cwd,
    executable: runner,
    version: 'fixture',
    mode: 'default',
    accountMode: 'native',
    capabilities: {
      modes: ['default'],
      streaming: true,
      tools: true,
      approvals: true,
      questions: false,
      interrupt: true,
      resume: true,
    },
    state: 'running',
    ...fields,
  };
}

export const event = (
  sequence: number,
  fields: Partial<NativeSessionEvent> & Pick<NativeSessionEvent, 'type'>,
): NativeSessionEvent => ({ sessionId: 's', generation: 'g', sequence, at: '', ...fields });

export const line = (value: unknown) => `${JSON.stringify(value)}\n`;

export function subagentReader(client: JournalClient, sessionId: string) {
  return (params: Record<string, unknown>) =>
    routeNativeSession(client, 'owner', Methods.NATIVE_SESSION_SUBAGENT_READ, {
      sessionId,
      ...params,
    }) as Promise<NativeSessionSubagentReadResult>;
}

/** Read every page, as a view does while `hasMore`, and count the reads it took. */
export async function readAllPages(
  read: ReturnType<typeof subagentReader>,
  subagentId: string,
): Promise<{ events: NativeSessionEvent[]; pages: number; cursor: string }> {
  const events: NativeSessionEvent[] = [];
  let cursor = '';
  for (let pages = 1; pages <= 1_000; pages += 1) {
    const page = await read({ subagentId, ...(cursor ? { cursor } : {}) });
    if (page.reset) events.length = 0;
    events.push(...page.events);
    cursor = page.cursor;
    if (!page.hasMore) return { events, pages, cursor };
  }
  throw new Error('Subagent pages never settled');
}

/** Run with environment overrides and a fresh temporary directory, restoring both after. */
export async function withTempEnv(
  overrides: (dir: string) => Record<string, string>,
  run: (dir: string) => Promise<void>,
): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'subagent-read-'));
  const values = overrides(dir);
  const previous = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
  Object.assign(process.env, values);
  try {
    await run(dir);
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(dir, { recursive: true, force: true });
  }
}
