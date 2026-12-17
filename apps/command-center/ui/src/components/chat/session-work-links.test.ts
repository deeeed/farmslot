import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

import type {
  NativeSessionInfo,
  NativeSessionSearchResult,
  NativeSessionWorkLinks,
} from '@farmslot/protocol';

import { litBindings, litText } from '../../testing/lit-text.js';
import type { CommandPaletteItem } from '../shared/command-palette-model.js';

import { parseLinkInput, renderLinkPopover, updateSessionLinks } from './native-link-popover.js';
import { renderNativeSessionHeader } from './native-session-header.js';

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

test('+ Link input reads PR URLs, short PRs, tickets, runs, and drops with the search grammar', () => {
  const add = (raw: string, repo?: string) => {
    const parsed = parseLinkInput(raw, repo);
    return parsed.ok ? JSON.stringify(parsed.add) : `error: ${parsed.error}`;
  };
  const pr = (number: number) =>
    JSON.stringify({
      prs: [
        {
          host: 'github.com',
          repo: 'deeeed/farmslot',
          number,
          url: `https://github.com/deeeed/farmslot/pull/${number}`,
        },
      ],
    });
  assert.equal(add('https://github.com/deeeed/farmslot/pull/3042'), pr(3042));
  assert.equal(add('#7', 'deeeed/farmslot'), pr(7));
  assert.equal(add('MANUAL-250'), '{"tickets":[{"tracker":"jira","key":"MANUAL-250"}]}');
  assert.equal(add('linear:eng-9'), '{"tickets":[{"tracker":"linear","key":"ENG-9"}]}');
  assert.equal(add('run:run-42'), '{"runIds":["run-42"]}');
  assert.equal(add('artifact:drop-9'), '{"dropIds":["drop-9"]}');
  assert.match(add('#7'), /^error: /, 'a bare number needs a repo');
  assert.match(add(''), /^error: /);
});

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
  const session = {
    id: 's',
    executionNodeId: 'node-a',
    runner: 'scripted',
    state: 'idle',
    cwd: '/tmp',
    workLinks: links,
  } as NativeSessionInfo;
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
  assert.deepEqual(litBindings(header, '.session='), [session]);
  const worker = renderNativeSessionHeader({
    ...context,
    worker: { runId: 'r', label: 'Worker' } as never,
  });
  assert.doesNotMatch(litText(worker), /native-linked-work-bar/);
});

function makeHost() {
  return {
    sessionItems: [] as readonly CommandPaletteItem[],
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
  assert.deepEqual(
    host.sessionItems.map((item) => [item.category, item.title, item.href, item.badge]),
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
  assert.match(host.sessionItems[0]!.subtitle ?? '', /deeeed\/farmslot · feat\/x · matched pr/);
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
  assert.deepEqual(
    host.sessionItems.map((item) => [item.title, item.subtitle]),
    [['Session search failed', 'pr: must be a number']],
  );
  await searchPaletteSessions(host, '   ', async () => result, 0);
  assert.deepEqual(host.sessionItems, []);
});
