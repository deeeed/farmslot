import assert from 'node:assert/strict';
import test from 'node:test';

import type { NativeSessionEvent } from '@farmslot/protocol';

import { delimiterForPath, parseDelimitedText } from '../../shared/tabular-preview.js';
import { isTabularPath } from '../../shared/workspace-file-preview.js';
import { buildChangeTree, collectTreeDirPaths } from '../../workspace/change-tree-model.js';
import {
  closeRecentWorkspaceTab,
  MAX_RECENT_WORKSPACE_TABS,
  recordRecentWorkspaceTab,
} from '../../workspace/tab-bar.js';

import {
  diffEntryCacheKey,
  diffScopeCacheKey,
  isCacheEntryFresh,
  LruCache,
  NativeWorkspaceCache,
  nativeWorkspaceScopeKey,
  workspaceRefreshToken,
} from './workspace-cache.js';
import { enrichChangeRowStats, filterChangesByStatus } from './workspace-changes-nav.js';
import {
  readCollapsedChangeDirs,
  readSavedDiffScope,
  writeCollapsedChangeDirs,
  writeSavedDiffScope,
} from './workspace-effects.js';
import {
  ancestorDirectories,
  buildGitStatusMap,
  countContentLines,
  filterChangedFiles,
  filterFileTree,
  formatByteSize,
  mergeTreeChildren,
  normalizeGitStatus,
  parseDiffStats,
  splitFilePath,
  toFileEntries,
} from './workspace-tree.js';

test('LruCache evicts least recently used entries and refreshes recency on get', () => {
  const cache = new LruCache<string>(2);
  cache.set('a', 'A', 100);
  cache.set('b', 'B', 101);
  // Touch 'a' so 'b' becomes the oldest entry.
  assert.equal(cache.get('a')?.value, 'A');
  cache.set('c', 'C', 102);

  assert.equal(cache.size, 2);
  assert.equal(cache.peek('b'), undefined);
  assert.equal(cache.peek('a')?.value, 'A');
  assert.equal(cache.peek('c')?.value, 'C');
});

test('invalidateAll preserves cached entries for 0ms reads while marking them stale for SWR', () => {
  const cache = new LruCache<string>(4);
  const entry = cache.set('src/app.ts', 'v1', 1_000);
  assert.equal(isCacheEntryFresh(entry, 5_000, 3_000), true);
  assert.equal(isCacheEntryFresh(entry, 5_000, 6_000), false);

  cache.invalidateAll();
  const stale = cache.get('src/app.ts');
  assert.equal(stale?.value, 'v1');
  assert.equal(isCacheEntryFresh(stale, 5_000, 1_500), false);
});

test('NativeWorkspaceCache isolates scopes and deduplicates in-flight prefetches', () => {
  const cache = new NativeWorkspaceCache();
  const scopeA = nativeWorkspaceScopeKey('sess-1', 'local');
  const scopeB = nativeWorkspaceScopeKey('sess-2', 'mini');

  assert.equal(cache.ensureScope(scopeA), true);
  assert.equal(cache.ensureScope(scopeA), false);
  cache.reads.set('src/a.ts', { path: 'src/a.ts', content: 'hello' }, 100);
  assert.equal(cache.beginInFlight('source:src/a.ts'), true);
  assert.equal(cache.beginInFlight('source:src/a.ts'), false);

  // Switching scope clears cached reads and in-flight tracking.
  assert.equal(cache.ensureScope(scopeB), true);
  assert.equal(cache.reads.size, 0);
  assert.equal(cache.isInFlight('source:src/a.ts'), false);
});

test('workspaceRefreshToken advances only on tool completion and turn boundaries', () => {
  const events: Array<Pick<NativeSessionEvent, 'type' | 'sequence'>> = [
    { sequence: 1, type: 'text.delta' },
    { sequence: 2, type: 'tool.completed' },
    { sequence: 3, type: 'text.delta' },
    { sequence: 4, type: 'thinking.delta' },
  ];
  assert.equal(workspaceRefreshToken(events), 2);

  events.push({ sequence: 5, type: 'turn.changes' });
  assert.equal(workspaceRefreshToken(events), 5);

  events.push({ sequence: 6, type: 'turn.completed' });
  assert.equal(workspaceRefreshToken(events), 6);
});

test('workspace-tree overlays git status, merges lazy children, and filters trees in O(N)', () => {
  assert.equal(normalizeGitStatus('??'), '?');
  assert.equal(normalizeGitStatus('A'), 'A');
  assert.equal(normalizeGitStatus('MM'), 'M');
  assert.equal(normalizeGitStatus('D'), 'D');
  assert.equal(normalizeGitStatus('R100'), 'R');

  const statusMap = buildGitStatusMap({
    files: [
      { path: 'src/adapters/surface.ts', status: 'M' },
      { path: 'src/new.ts', status: '??' },
    ],
  });
  assert.equal(statusMap.get('src/adapters/surface.ts'), 'M');
  assert.equal(statusMap.get('src/new.ts'), '?');

  const root = toFileEntries([
    { path: 'src', name: 'src', directory: true },
    { path: 'README.md', name: 'README.md', directory: false },
  ]);
  const withSrc = mergeTreeChildren(
    root,
    'src',
    toFileEntries([
      { path: 'src/adapters', name: 'adapters', directory: true },
      { path: 'src/index.ts', name: 'index.ts', directory: false },
    ]),
  );
  const withAdapters = mergeTreeChildren(
    withSrc,
    'src/adapters',
    toFileEntries([{ path: 'src/adapters/surface.ts', name: 'surface.ts', directory: false }]),
  );

  // Refreshing root preserves already-expanded nested subtrees.
  const refreshedRoot = mergeTreeChildren(withAdapters, '.', root);
  assert.equal(refreshedRoot[0]?.children?.[0]?.children?.[0]?.path, 'src/adapters/surface.ts');

  // Filtering keeps ancestor directories leading to matching files.
  const filtered = filterFileTree(refreshedRoot, 'surface');
  assert.equal(filtered.length, 1);
  assert.equal(filtered[0]?.path, 'src');
  assert.equal(filtered[0]?.children?.[0]?.path, 'src/adapters');
  assert.equal(filtered[0]?.children?.[0]?.children?.[0]?.path, 'src/adapters/surface.ts');

  const changesFiltered = filterChangedFiles(
    [{ path: 'src/adapters/surface.ts' }, { path: 'README.md' }],
    'ADAPTERS',
  );
  assert.deepEqual(changesFiltered, [{ path: 'src/adapters/surface.ts' }]);
});

test('LruCache enforces character-weight budgets in addition to entry count', () => {
  const cache = new LruCache<string>(10, 10, (value) => value.length);
  cache.set('a', '12345', 1);
  cache.set('b', '67890', 2);
  assert.equal(cache.size, 2);
  assert.equal(cache.weight, 10);

  // Adding 4 more chars evicts oldest ('a') to stay within 10-char budget.
  cache.set('c', 'abcd', 3);
  assert.equal(cache.peek('a'), undefined);
  assert.equal(cache.peek('b')?.value, '67890');
  assert.equal(cache.peek('c')?.value, 'abcd');
  assert.equal(cache.weight, 9);

  // An oversized single value is not retained.
  cache.set('huge', 'x'.repeat(20), 4);
  assert.equal(cache.peek('huge'), undefined);
});

test('mergeTreeChildren preserves expanded subfolders for non-dot roots and ignores unknown targets', () => {
  const subRoot = toFileEntries([
    { path: 'src/foo/sub', name: 'sub', directory: true },
    { path: 'src/foo/a.ts', name: 'a.ts', directory: false },
  ]);
  const withSub = mergeTreeChildren(
    subRoot,
    'src/foo/sub',
    toFileEntries([{ path: 'src/foo/sub/deep.ts', name: 'deep.ts', directory: false }]),
    false,
  );
  // Refreshing non-dot root 'src/foo' with isRoot=true keeps expanded 'src/foo/sub' children.
  const refreshed = mergeTreeChildren(withSub, 'src/foo', subRoot, true);
  assert.equal(refreshed[0]?.children?.[0]?.path, 'src/foo/sub/deep.ts');

  // Late expansion for an absent folder returns existing tree unchanged.
  const afterStale = mergeTreeChildren(
    refreshed,
    'other/dir',
    toFileEntries([{ path: 'other/dir/x.ts', name: 'x.ts', directory: false }]),
    false,
  );
  assert.equal(afterStale, refreshed);
});

test('workspace-tree metadata helpers format paths, diff stats, lines, and sizes', () => {
  assert.deepEqual(splitFilePath('src/adapters/surface.ts'), {
    dir: 'src/adapters/',
    base: 'surface.ts',
  });
  assert.deepEqual(splitFilePath('README.md'), { dir: '', base: 'README.md' });
  assert.deepEqual(
    parseDiffStats(
      ['--- a/app.ts', '+++ b/app.ts', '@@ -1,2 +1,3 @@', '-old', '+new1', '+new2'].join('\n'),
    ),
    { additions: 2, deletions: 1 },
  );
  assert.equal(countContentLines('a\nb\nc\n'), 3);
  assert.equal(countContentLines(''), 0);
  assert.equal(formatByteSize(512), '512 B');
  assert.equal(formatByteSize(2048), '2.0 KB');
  assert.equal(isTabularPath('stats/daily.csv'), true);
  assert.equal(isTabularPath('stats/daily.TSV'), true);
  assert.equal(isTabularPath('stats/daily.txt'), false);
  assert.deepEqual(ancestorDirectories('a/b/c/file.ts'), ['a', 'a/b', 'a/b/c']);
  assert.deepEqual(ancestorDirectories('a/b/c/file.ts', 'a'), ['a/b', 'a/b/c']);
});

test('NativeWorkspaceCache isolates working-tree and branch diff scopes without collisions', () => {
  const cache = new NativeWorkspaceCache();
  cache.ensureScope('s1\u001flocal\u001f');
  cache.setChanges({ files: [{ path: 'a.ts', status: 'M' }], scope: 'working-tree' }, 100);
  cache.setChanges(
    {
      files: [
        { path: 'a.ts', status: 'M' },
        { path: 'b.ts', status: 'A' },
      ],
      scope: 'branch',
      baseRef: 'origin/main',
    },
    100,
    'branch',
    'origin/main',
  );
  assert.equal(cache.getChanges('working-tree')?.value.files.length, 1);
  assert.equal(cache.getChanges('branch', 'origin/main')?.value.files.length, 2);
  assert.equal(cache.getChanges('branch', 'main'), undefined);
  assert.notEqual(diffScopeCacheKey('working-tree'), diffScopeCacheKey('branch', 'origin/main'));
  assert.notEqual(
    diffEntryCacheKey('a.ts', 'working-tree'),
    diffEntryCacheKey('a.ts', 'branch', 'origin/main'),
  );
});

test('shared buildChangeTree compacts single-child chains, rolls up diff stats, filters status, and persists collapsed dirs', () => {
  const rows = [
    { path: '02-org/evidence/generated/a.csv', status: 'M' },
    { path: '02-org/evidence/generated/b.csv', status: '??' },
    { path: 'README.md', status: 'D' },
  ];
  const stats = new Map([
    ['02-org/evidence/generated/a.csv', { additions: 10, deletions: 4 }],
    ['02-org/evidence/generated/b.csv', { additions: 5, deletions: 0 }],
  ]);
  const tree = buildChangeTree(
    enrichChangeRowStats(rows, (p) => stats.get(p)),
    { compact: true },
  );
  assert.equal(tree.length, 2);
  assert.equal(tree[0]?.type, 'dir');
  if (tree[0]?.type === 'dir') {
    assert.equal(tree[0].name, '02-org/evidence/generated');
    assert.equal(tree[0].path, '02-org/evidence/generated');
    assert.equal(tree[0].count, 2);
    assert.equal(tree[0].additions, 15);
    assert.equal(tree[0].deletions, 4);
  }
  assert.deepEqual(collectTreeDirPaths(tree), ['02-org/evidence/generated']);
  assert.equal(filterChangesByStatus(rows, 'all').length, 3);
  assert.deepEqual(
    filterChangesByStatus(rows, 'modified').map((r) => r.path),
    ['02-org/evidence/generated/a.csv', 'README.md'],
  );
  assert.deepEqual(
    filterChangesByStatus(rows, 'untracked').map((r) => r.path),
    ['02-org/evidence/generated/b.csv'],
  );

  writeCollapsedChangeDirs('scope-persist', new Set(['02-org/evidence/generated']));
  assert.deepEqual([...readCollapsedChangeDirs('scope-persist')], ['02-org/evidence/generated']);
  writeCollapsedChangeDirs('scope-persist', new Set());
  assert.deepEqual([...readCollapsedChangeDirs('scope-persist')], []);

  // Producer-supplied numstat counts roll up to folders before any individual file diff is cached.
  const producerTree = buildChangeTree(
    enrichChangeRowStats(
      [
        { path: 'pkg/a.ts', status: 'M', additions: 8, deletions: 2 },
        { path: 'pkg/b.ts', status: 'A', additions: 12, deletions: 0 },
      ],
      () => undefined,
    ),
    { compact: true },
  );
  assert.equal(producerTree[0]?.type, 'dir');
  if (producerTree[0]?.type === 'dir') {
    assert.equal(producerTree[0].additions, 20);
    assert.equal(producerTree[0].deletions, 2);
  }

  writeSavedDiffScope('scope-persist', 'branch', 'origin/main');
  assert.deepEqual(readSavedDiffScope('scope-persist'), {
    scope: 'branch',
    baseRef: 'origin/main',
  });
  writeSavedDiffScope('scope-persist', 'working-tree', '');
  assert.deepEqual(readSavedDiffScope('scope-persist'), { scope: 'working-tree', baseRef: '' });
});

test('open file tabs cap at 6 with LRU eviction and select neighbor on active close', () => {
  let tabs = recordRecentWorkspaceTab([], { path: 'f1.ts', display: 'source' }, 1);
  for (let i = 2; i <= MAX_RECENT_WORKSPACE_TABS; i++) {
    tabs = recordRecentWorkspaceTab(tabs, { path: `f${i}.ts`, display: 'source' }, i);
  }
  assert.equal(tabs.length, 6);
  // Touch f1.ts so f2.ts becomes the least recently used tab.
  tabs = recordRecentWorkspaceTab(tabs, { path: 'f1.ts', display: 'diff' }, 10);
  tabs = recordRecentWorkspaceTab(tabs, { path: 'f7.ts', display: 'source' }, 11);
  assert.equal(tabs.length, 6);
  assert.equal(
    tabs.some((t) => t.path === 'f2.ts'),
    false,
  );
  assert.equal(tabs.find((t) => t.path === 'f1.ts')?.display, 'diff');

  const closed = closeRecentWorkspaceTab(tabs, 'f1.ts', 'f1.ts');
  assert.equal(closed.tabs.length, 5);
  assert.equal(closed.nextActive?.path, 'f3.ts');
});

test('parseDelimitedText handles RFC-4180 CSV/TSV quoting, CRLF, numeric detection, row caps, and malformed quotes', () => {
  const csv =
    '\uFEFFname,amount,notes\r\n"Alice, A.",1234.50,"line1\r\n""quoted"""\r\nBob,-42,ok\r\n';
  const parsed = parseDelimitedText(csv, delimiterForPath('report.csv'));
  assert.equal(parsed.malformed, undefined);
  assert.deepEqual(parsed.headers, ['name', 'amount', 'notes']);
  assert.deepEqual(parsed.rows, [
    ['Alice, A.', '1234.50', 'line1\n"quoted"'],
    ['Bob', '-42', 'ok'],
  ]);
  assert.deepEqual(parsed.numericColumns, [false, true, false]);
  assert.equal(parsed.truncated, false);

  const tsv = parseDelimitedText('k\tv\nalpha\t10\nbeta\t20\n', delimiterForPath('data.tsv'));
  assert.deepEqual(tsv.rows, [
    ['alpha', '10'],
    ['beta', '20'],
  ]);
  assert.deepEqual(tsv.numericColumns, [false, true]);

  const big = ['id,val', ...Array.from({ length: 12 }, (_, i) => `${i},${i * 2}`)].join('\n');
  const capped = parseDelimitedText(big, ',', 5);
  assert.equal(capped.rows.length, 5);
  assert.equal(capped.totalRows, 12);
  assert.equal(capped.truncated, true);

  const malformed = parseDelimitedText('a,b\n"unclosed,1\n', ',');
  assert.ok(malformed.malformed);
});
