import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

import type {
  NativeSessionInfo,
  NativeSessionSearchResult,
  NativeSessionWorkLinks,
} from '@farmslot/protocol';

import { litBindings, litButtonClick, litText } from '../../testing/lit-text.js';
import { pageWindow } from '../../testing/page-globals.js';
import type { PaletteSessionResults } from '../shared/command-palette-sessions.js';

import {
  type LinkPopoverContext,
  type LinkPopoverView,
  renderLinkPopover,
  updateSessionLinks,
} from './native-link-popover.js';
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

const NEW_VIEW: LinkPopoverView = {
  adding: false,
  editing: false,
  filter: 'all',
  query: '',
  draft: '',
};
/** Renders the rows of the keyed `repeat` list, which lit only does in a DOM. */
const expandRepeat = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(expandRepeat);
  if (typeof value !== 'object' || value === null) return value;
  if (!('values' in value) || !Array.isArray(value.values)) return value;
  const { values } = value;
  if ('_$litDirective$' in value) return values[0].map(values[2]);
  return { ...value, values: values.map(expandRepeat) };
};
const popover = (context: Partial<LinkPopoverContext>) => {
  const template = renderLinkPopover({
    links,
    view: NEW_VIEW,
    busy: false,
    error: '',
    onView() {},
    onAdd() {},
    onRemove() {},
    onDeleteDrop() {},
    onClose() {},
    ...context,
  });
  return expandRepeat(template);
};
const testIds = (template: unknown) =>
  [...litText(template).matchAll(/data-testid="([^"]+)"/g)].map((match) => match[1]);

test('popover offers Dismiss for auto links and Remove for manual ones, passing the removal', () => {
  const removed: unknown[] = [];
  // Browsing shows no removal controls; editing puts one on each row.
  assert.ok(!testIds(popover({})).includes('native-link-remove'));
  const template = popover({
    view: { ...NEW_VIEW, editing: true },
    onRemove: (remove) => removed.push(remove),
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
  const deleted: string[] = [];
  const createdAt = new Date(Date.now() - 2 * 3_600_000).toISOString();
  const template = popover({
    view: { ...NEW_VIEW, editing: true },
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
    onDeleteDrop: (item) => deleted.push(item.id),
    onRemove: (remove) => removed.push(remove),
  });
  const text = litText(template);
  assert.match(text, /Drops 1[\s\S]*Release board[\s\S]*HTML[\s\S]*2h ago[\s\S]*Remove/);
  // A drop missing from the list is folded away below the rows, with nothing to open.
  assert.match(text, /Release board[\s\S]*<details[\s\S]*1 expired drop<[\s\S]*drop gone0000/);
  assert.doesNotMatch(text, /<details[^>]*open/);
  assert.deepEqual(litBindings(template, /href=$/), ['#drops?drop=d1aaaaaa-1']);
  let question = '';
  let answer = false;
  // Stubbed browser dialog.
  Reflect.set(pageWindow, 'confirm', (text: string) => {
    question = text;
    return answer;
  });
  const clicks = litBindings(template, /@click=$/).filter((value) => typeof value === 'function');
  for (const click of clicks) (click as () => void)();
  assert.deepEqual(removed.splice(0), [
    { dropIds: ['d1aaaaaa-1'] },
    { dropIds: ['gone0000-9'] },
    { dropIds: ['gone0000-9'] },
  ]);
  // Only a listed drop can be deleted, and only once confirmed.
  assert.equal(testIds(template).filter((id) => id === 'native-link-delete-drop').length, 1);
  assert.match(question, /Delete "Release board"/);
  assert.deepEqual(deleted, []);
  answer = true;
  litButtonClick(template, 'native-link-delete-drop')?.();
  assert.deepEqual(deleted, ['d1aaaaaa-1']);
  Reflect.deleteProperty(globalThis, 'window');
});

test('popover filters and searches above the rows, and keeps the form behind + Add', () => {
  const changes: Partial<LinkPopoverView>[] = [];
  const many = { ...links, dropIds: Array.from({ length: 50 }, (_, i) => `drop-${i}`) };
  const onView = (change: Partial<LinkPopoverView>) => changes.push(change);
  const drops = many.dropIds.map((id, i) => ({
    id,
    kind: 'text' as const,
    text: id,
    principalId: 'p',
    createdAt: new Date(i).toISOString(),
  }));
  const browsing = popover({ links: many, drops, onView });
  // Drops wait folded away until their titles load, and still open.
  const loading = popover({ links: many });
  assert.match(litText(loading), /Drops 50[\s\S]*50 drops, titles not loaded/);
  assert.equal(litBindings(loading, /href=$/).at(-1), '#drops?drop=drop-0');
  assert.deepEqual(testIds(browsing).slice(0, 10), [
    'native-link-popover',
    'native-link-edit',
    'native-link-add-toggle',
    'native-link-close',
    ...Array<string>(5).fill('native-link-filter'),
    'native-link-search',
  ]);
  assert.match(
    litText(browsing),
    /Linked work \(53\)[\s\S]*All 53[\s\S]*Drops 50[\s\S]*PRs 1[\s\S]*Tickets 1[\s\S]*Runs 1/,
  );
  assert.equal(litBindings(browsing, /href=$/)[0], '#drops?drop=drop-49');
  // Three links need no search field.
  assert.ok(!testIds(popover({})).includes('native-link-search'));

  const runs = popover({ links: many, view: { ...NEW_VIEW, filter: 'run' } });
  assert.deepEqual(litBindings(runs, /href=$/), ['#run/run-1']);
  const nothingFound = popover({ links: many, view: { ...NEW_VIEW, query: 'zzz' } });
  assert.match(litText(nothingFound), /All 0[\s\S]*No linked work matches/);

  assert.ok(!testIds(browsing).includes('native-link-form'));
  litButtonClick(browsing, 'native-link-add-toggle')?.();
  const adding = popover({ links: many, view: { ...NEW_VIEW, adding: true }, onView });
  const order = testIds(adding);
  assert.ok(order.indexOf('native-link-form') < order.indexOf('native-link-filter'));
  assert.match(litText(adding), /<label for="native-link-input">Link work item<\/label>/);
  litButtonClick(adding, 'native-link-cancel')?.();
  assert.deepEqual(changes, [
    { adding: true, draft: '' },
    { adding: false, draft: '' },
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
