import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

import type {
  NativeSessionInfo,
  NativeSessionSearchResult,
  NativeSessionWorkLinks,
} from '@farmslot/protocol';

import { litBindings, litText } from '../../testing/lit-text.js';
import type { PaletteSessionResults } from '../shared/command-palette-sessions.js';

import { renderLinkPopover, updateSessionLinks } from './native-link-popover.js';
import { renderNativeSessionHeader } from './native-session-header.js';
import type { NativeWorkerViewTarget } from './native-worker-target.js';

// Stubbed RPC port: palette searches pass their own `request`, so the default gateway is inert.
mock.module('../../gateway-client.js', { namedExports: { gateway: {} } });
const { searchPaletteSessions } = await import('../shared/command-palette-sessions.js');

const links: NativeSessionWorkLinks = {
  repo: 'deeeed/farmslot',
  prs: [
    {
      host: 'github.com',
      repo: 'deeeed/farmslot',
      number: 3012,
      url: 'https://github.com/deeeed/farmslot/pull/3012',
      source: 'auto',
      attachedAt: '2026-12-17T00:00:00.000Z',
    },
  ],
  tickets: [
    { tracker: 'jira', key: 'ABC-1', source: 'manual', attachedAt: '2026-12-17T00:00:00.000Z' },
  ],
  runIds: ['run-1'],
  dropIds: [],
};

test('popover offers Dismiss for auto links and Remove for manual ones, passing the removal', () => {
  const removed: unknown[] = [];
  const template = renderLinkPopover({
    links,
    draft: '',
    busy: false,
    error: '',
    onDraft() {},
    onAdd() {},
    onRemove: (remove) => removed.push(remove),
    onClose() {},
  });
  const text = litText(template);
  assert.match(text, /deeeed\/farmslot#3012[\s\S]*auto[\s\S]*Dismiss/);
  assert.match(text, /ABC-1[\s\S]*Remove/);
  const clicks = litBindings(template, /@click=$/).filter((value) => typeof value === 'function');
  for (const click of clicks) (click as () => void)();
  assert.deepEqual(removed, [
    { prs: [{ host: 'github.com', repo: 'deeeed/farmslot', number: 3012 }] },
    { tickets: [{ tracker: 'jira', key: 'ABC-1' }] },
    { runIds: ['run-1'] },
  ]);
});

test('popover rows show resolved drop labels, kind and age, and open or remove the linked id', () => {
  const removed: unknown[] = [];
  const createdAt = new Date(Date.now() - 2 * 3_600_000).toISOString();
  const template = renderLinkPopover({
    links: { ...links, prs: [], tickets: [], runIds: [], dropIds: ['d1aaaaaa-1', 'gone0000-9'] },
    drops: [
      {
        id: 'd1aaaaaa-1',
        kind: 'artifact',
        text: '',
        label: 'Release board',
        principalId: 'p',
        createdAt,
        artifact: { contentType: 'text/html', byteLength: 1, sha256: 'x', path: '/p' },
      },
    ],
    draft: '',
    busy: false,
    error: '',
    onDraft() {},
    onAdd() {},
    onRemove: (remove) => removed.push(remove),
    onClose() {},
  });
  const text = litText(template);
  assert.match(text, /Release board[\s\S]*HTML[\s\S]*2h ago[\s\S]*Remove/);
  // A drop missing from the list keeps its short id.
  assert.match(text, /drop gone0000[\s\S]*Remove/);
  assert.deepEqual(litBindings(template, /href=$/), [
    '#drops?drop=d1aaaaaa-1',
    '#drops?drop=gone0000-9',
  ]);
  const clicks = litBindings(template, /@click=$/).filter((value) => typeof value === 'function');
  for (const click of clicks) (click as () => void)();
  assert.deepEqual(removed, [{ dropIds: ['d1aaaaaa-1'] }, { dropIds: ['gone0000-9'] }]);
});

test('updateSessionLinks calls native.session.links.update with the session target', async () => {
  // Stubbed RPC port: records the call and echoes links back.
  const calls: Array<{ method: string; params: unknown }> = [];
  const result = await updateSessionLinks(
    {
      request: async <T>(method: string, params?: unknown) => {
        calls.push({ method, params });
        return { sessionId: 's', executionNodeId: 'node-a', workLinks: links } as T;
      },
    },
    { sessionId: 's', executionNodeId: 'node-a', add: { runIds: ['run-1'] } },
  );
  assert.deepEqual(calls, [
    {
      method: 'native.session.links.update',
      params: { sessionId: 's', executionNodeId: 'node-a', add: { runIds: ['run-1'] } },
    },
  ]);
  assert.equal(result.workLinks.prs[0]?.number, 3012);
});

test('the session header mounts the linked-work bar for chats but not worker panes', () => {
  const session: NativeSessionInfo = {
    id: 's',
    generation: 'gen-1',
    hostPid: 100,
    runner: 'scripted',
    nativeSessionId: 'ns-s',
    ownerPrincipalId: 'owner-1',
    executionNodeId: 'node-a',
    accountContextId: 'native-local:owner-1',
    cwd: '/tmp/workspace',
    executable: 'scripted',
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
    workLinks: links,
  };
  const context = {
    selectedId: 's',
    selectedNodeId: 'node-a',
    session,
    connected: true,
    caughtUp: true,
    busy: false,
    workspace: false,
    workspaceAllowed: false,
    taskHistory: false,
    fullscreen: false,
    requestCount: 0,
    toggleFullscreen() {},
    refresh() {},
    toggleWorkspace() {},
  };
  const header = renderNativeSessionHeader(context);
  assert.match(litText(header), /<native-linked-work-bar/);
  assert.match(litText(header), /<native-session-cockpit-chips/);
  // The Live Plan / Skills chips and the linked-work bar both bind the session.
  assert.deepEqual(litBindings(header, '.session='), [session, session]);
  const worker: NativeWorkerViewTarget = {
    runId: 'run-1',
    contextId: 'ctx-1',
    label: 'Worker',
    readOnly: false,
    binding: {
      sessionId: 's',
      executionNodeId: 'node-a',
      ownerPrincipalId: 'owner-1',
      leaseId: 'lease-1',
      commandId: 'cmd-1',
    },
  };
  const workerHeader = renderNativeSessionHeader({
    ...context,
    worker,
  });
  assert.doesNotMatch(litText(workerHeader), /native-linked-work-bar/);
  assert.doesNotMatch(litText(workerHeader), /native-session-cockpit-chips/);
});

function makeHost() {
  const sessionResults: PaletteSessionResults = { query: '', items: [] };
  return {
    sessionResults,
    updates: 0,
    requestUpdate() {
      this.updates += 1;
    },
  };
}

const result: NativeSessionSearchResult = {
  hits: [
    {
      sessionId: 'abcdef12-0000-4000-8000-000000000000',
      executionNodeId: 'node-a',
      title: 'Wave 3 lane',
      repo: 'deeeed/farmslot',
      branch: 'feat/x',
      state: 'active',
      updatedAt: '2026-12-17T00:00:00.000Z',
      matchReasons: ['pr'],
    },
  ],
  truncated: false,
  engine: 'fts5',
  elapsedMs: 2,
};

test('Cmd+K Sessions & PRs maps native.session.search hits to palette rows', async () => {
  const host = makeHost();
  const queries: string[] = [];
  await searchPaletteSessions(
    host,
    '  pr:3042 ',
    async (query) => {
      queries.push(query);
      return result;
    },
    0,
  );
  assert.deepEqual(queries, ['pr:3042']);
  assert.equal(host.sessionResults.query, 'pr:3042');
  assert.deepEqual(
    host.sessionResults.items.map((item) => [item.category, item.title, item.href, item.badge]),
    [
      [
        'Sessions & PRs',
        'Wave 3 lane',
        '#native?sessionId=abcdef12-0000-4000-8000-000000000000&executionNodeId=node-a',
        'active',
      ],
      [
        'Sessions & PRs',
        'Search all sessions for "pr:3042"',
        '#sessions?sessionQuery=pr%3A3042',
        undefined,
      ],
    ],
  );
  assert.match(
    host.sessionResults.items[0]!.subtitle ?? '',
    /deeeed\/farmslot · feat\/x · matched pr/,
  );
});

test('only the newest query lands, failures surface as a row, and clearing empties the section', async () => {
  const host = makeHost();
  const stale = searchPaletteSessions(host, 'old', async () => result, 0);
  const failed = searchPaletteSessions(
    host,
    'pr:bad',
    async () => {
      throw new Error('pr: must be a number');
    },
    0,
  );
  await Promise.all([stale, failed]);
  // Rows carry their query, so the palette shows them only while that exact query is typed.
  assert.equal(host.sessionResults.query, 'pr:bad');
  assert.deepEqual(
    host.sessionResults.items.map((item) => [item.title, item.subtitle]),
    [['Session search failed', 'pr: must be a number']],
  );
  await searchPaletteSessions(host, '   ', async () => result, 0);
  assert.deepEqual(host.sessionResults.items, []);
});
