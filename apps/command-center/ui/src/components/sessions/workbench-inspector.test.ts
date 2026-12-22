import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

import type { WorkbenchRecord } from '@farmslot/protocol';

import '../../testing/page-globals.js';

import { litText } from '../../testing/lit-text.js';

import { renderWorkbenchRail } from './workbench-rail.js';

function expandRepeat(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(expandRepeat);
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    if ('_$litDirective$' in record && Array.isArray(record.values)) {
      const [items, second, third] = record.values;
      if (items && typeof (items as Iterable<unknown>)[Symbol.iterator] === 'function') {
        const templateFn = (typeof third === 'function' ? third : second) as
          | ((item: unknown, index: number) => unknown)
          | undefined;
        if (typeof templateFn === 'function') {
          return Array.from(items as Iterable<unknown>, (item, index) =>
            expandRepeat(templateFn(item, index)),
          );
        }
      }
      return record.values.map(expandRepeat);
    }
    if ('strings' in record && Array.isArray(record.values)) {
      return { strings: record.strings, values: record.values.map(expandRepeat) };
    }
  }
  return value;
}

const renderExpandedText = (tpl: unknown) => litText(expandRepeat(tpl));

mock.module('./workbench-attention.js', {});
mock.module('./workbench-chat-layers.js', {});
const { renderWorkbenchInspector } = await import('./workbench-inspector.js');

test('linked PRs take their color from the stylesheet, so hover can change it', () => {
  const record: WorkbenchRecord = {
    key: 'native:node-a/s1',
    ref: { entity: 'native', executionNodeId: 'node-a', sessionId: 's1' },
    title: 'Session',
    archetype: 'lead',
    roles: {},
    executionCount: 0,
    links: { prs: [], prCount: 1, ticketCount: 0, runCount: 0, dropCount: 0 },
    tmuxLinkCount: 0,
    attention: { descendantCount: 0 },
    leases: [],
    leasesOverflow: false,
    layers: { passive: { failingChecks: 0 } },
    updatedAt: '2026-12-21T00:00:00.000Z',
    revision: '1',
  };
  const rendered = litText(
    renderWorkbenchInspector({
      host: { requestUpdate: () => undefined },
      record,
      detail: {
        leases: [],
        executions: [],
        children: [],
        prs: [
          {
            host: 'example.test',
            repo: 'example/repo',
            number: 7,
            url: 'https://example.test/pull/7',
          },
        ],
      },
      activePane: 'diff-prs',
      loading: false,
      actable: false,
      error: '',
      onSelectPane: () => undefined,
      onSelectRow: () => undefined,
    }),
  );
  const link = rendered.match(/<a\b[^>]*?href=https:\/\/example\.test\/pull\/7[^>]*/)?.[0];
  assert.ok(link, 'PR link rendered');
  assert.match(link, /class="wb-pr-link"/);
  assert.doesNotMatch(link, /\sstyle=/);
});

test('workbench rail renders single-row Repo counts, +N repos tooltip pill, and PR / Work +N PR stack badge', () => {
  const multiRecord: WorkbenchRecord = {
    key: 'native:node-a/11111111-0000-4000-8000-000000000000',
    ref: {
      entity: 'native',
      executionNodeId: 'node-a',
      sessionId: '11111111-0000-4000-8000-000000000000',
    },
    title: 'Multi-repo lead',
    archetype: 'lead',
    roles: {},
    executionCount: 1,
    links: {
      prs: [
        { repo: 'deeeed/farmslot', number: 10 },
        { repo: 'MetaMask/core', number: 20 },
      ],
      prCount: 3,
      ticketCount: 0,
      runCount: 0,
      dropCount: 0,
    },
    tmuxLinkCount: 0,
    workspace: {
      repo: 'deeeed/farmslot',
      secondaryRepos: ['MetaMask/core', 'MetaMask/mobile'],
      branch: 'feat/stack',
    },
    attention: { descendantCount: 0 },
    leases: [],
    leasesOverflow: false,
    layers: { passive: { failingChecks: 0 } },
    updatedAt: '2026-12-21T00:00:00.000Z',
    revision: '1',
  };
  const foreignRecord: WorkbenchRecord = {
    ...multiRecord,
    key: 'native:node-a/22222222-0000-4000-8000-000000000000',
    ref: {
      entity: 'native',
      executionNodeId: 'node-a',
      sessionId: '22222222-0000-4000-8000-000000000000',
    },
    title: 'another principal',
    foreignRedacted: true,
  };
  const callbacks = {
    onGroupChange: () => undefined,
    onFacetChange: () => undefined,
    onKindChange: () => undefined,
    onQueryInput: () => undefined,
    onSearchKeyDown: () => undefined,
    onSearchBlur: () => undefined,
    onSelectRow: () => undefined,
    onLoadMoreRows: () => undefined,
    onLoadMoreClaims: () => undefined,
    onSwitchClassic: () => undefined,
  };
  const baseState = {
    rows: [multiRecord, multiRecord, foreignRecord],
    totalRows: 2,
    hasMoreRows: false,
    loadingMoreRows: false,
    counts: { all: 2, 'needs-you': 0, runs: 0, chats: 2, tmux: 0, 'holding-device': 0 },
    claims: [],
    totalClaims: 0,
    hasMoreClaims: false,
    loadingMoreClaims: false,
    facet: 'all' as const,
    kind: 'all' as const,
    query: '',
    selectedKey: '',
    loading: false,
    error: '',
  };

  const repoHtml = renderExpandedText(
    renderWorkbenchRail({ ...baseState, groupMode: 'project' }, callbacks),
  );
  assert.equal((repoHtml.match(/data-workbench-row=native:node-a\/1111/g) ?? []).length, 1);
  assert.match(
    repoHtml,
    /data-testid="workbench-multi-repo-pill"[^>]*data-tooltip=Repos: deeeed\/farmslot, MetaMask\/core, MetaMask\/mobile[^>]*>\+2 repos</,
  );
  assert.equal((repoHtml.match(/data-testid="workbench-multi-repo-pill"/g) ?? []).length, 1);
  assert.doesNotMatch(repoHtml, /workbench-pr-stack-pill/);

  const workHtml = renderExpandedText(
    renderWorkbenchRail({ ...baseState, groupMode: 'work' }, callbacks),
  );
  assert.match(
    workHtml,
    /data-testid="workbench-pr-stack-pill"[^>]*data-tooltip=PRs \(3\): deeeed\/farmslot#10, MetaMask\/core#20, \+1 more[^>]*>\+2 PRs</,
  );
  assert.equal((workHtml.match(/data-testid="workbench-pr-stack-pill"/g) ?? []).length, 1);
});

test('a workbench chat row carries the Observable Work strip only when it has a unit', () => {
  const observableWork = {
    id: 'd'.repeat(32),
    title: 'Lane task',
    state: 'running' as const,
    done: 1,
    total: 2,
    verifiedPass: false,
    updatedAt: 1_797_900_000_000,
  };
  const row = (layers: Partial<WorkbenchRecord['layers']>, foreignRedacted = false) => {
    const record: WorkbenchRecord = {
      key: 'native:node-a/s1',
      ref: { entity: 'native', executionNodeId: 'node-a', sessionId: 's1' },
      title: 'Lane',
      archetype: 'native-chat',
      roles: {},
      executionCount: 1,
      links: { prs: [], prCount: 0, ticketCount: 0, runCount: 0, dropCount: 0 },
      tmuxLinkCount: 0,
      attention: { descendantCount: 0 },
      leases: [],
      leasesOverflow: false,
      layers: { passive: { failingChecks: 0 }, ...layers },
      ...(foreignRedacted ? { foreignRedacted } : {}),
      updatedAt: '2026-12-21T00:00:00.000Z',
      revision: '1',
    };
    return renderExpandedText(
      renderWorkbenchRail(
        {
          rows: [record],
          totalRows: 1,
          hasMoreRows: false,
          loadingMoreRows: false,
          counts: { all: 1, 'needs-you': 0, runs: 0, chats: 1, tmux: 0, 'holding-device': 0 },
          claims: [],
          totalClaims: 0,
          hasMoreClaims: false,
          loadingMoreClaims: false,
          groupMode: 'flat',
          facet: 'all',
          kind: 'all',
          query: '',
          selectedKey: '',
          loading: false,
          error: '',
        },
        {
          onGroupChange: () => undefined,
          onFacetChange: () => undefined,
          onKindChange: () => undefined,
          onQueryInput: () => undefined,
          onSearchKeyDown: () => undefined,
          onSearchBlur: () => undefined,
          onSelectRow: () => undefined,
          onLoadMoreRows: () => undefined,
          onLoadMoreClaims: () => undefined,
          onSwitchClassic: () => undefined,
        },
      ),
    );
  };
  assert.match(row({ observableWork }), /observable-work-strip/);
  assert.doesNotMatch(row({}), /observable-work-strip/);
  assert.doesNotMatch(row({ observableWork }, true), /observable-work-strip/);
});
