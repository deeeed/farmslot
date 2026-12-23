import assert from 'node:assert/strict';
import test from 'node:test';

import {
  applyPathDelta,
  diffSortedPaths,
  fileMentionAt,
  FileSearch,
  mergeWorkspaceIndex,
  parseFileQuery,
  prepareFileSearch,
} from '../src/workspace-files/index.js';

const FILES = [
  'README.md',
  'apps/command-center/ui/src/components/search-panel.ts',
  'apps/command-center/ui/src/components/slot-view/slot-view-data-effects.test.ts',
  'apps/command-center/ui/src/components/slot-view/slot-view-data-effects.ts',
  'apps/command-center/ui/src/components/slot-view/slot-view-url-state.ts',
  'apps/command-center/ui/src/components/slot-view/slot-view.ts',
  'apps/companion/src/components/PRCard.tsx',
  'docs/slot/view/data.md',
  'packages/protocol/src/index.ts',
  'services/gateway/src/index.ts',
  'services/gateway/src/savedata.ts',
].sort();
const search = (query: string, context = {}) =>
  new FileSearch(prepareFileSearch(FILES), context).search(query);
const paths = (query: string, context = {}) =>
  search(query, context).matches.map((match) => match.path);

test('initials of a filename find it, above scattered matches', () => {
  const found = paths('svdata');
  assert.match(found[0], /slot-view-data-effects\.ts$/);
  assert.ok(found.includes('services/gateway/src/savedata.ts'));
});

test('an exact filename, then a filename without extension, outrank longer names', () => {
  assert.match(paths('slot-view.ts')[0], /\/slot-view\.ts$/);
  assert.match(paths('slot-view')[0], /\/slot-view\.ts$/);
  assert.equal(paths('prcard')[0], 'apps/companion/src/components/PRCard.tsx');
});

test('every space-separated term must match, in any order', () => {
  assert.deepEqual(paths('index gateway'), ['services/gateway/src/index.ts']);
  assert.deepEqual(paths('index gateway nothere'), []);
});

test('a position is parsed off the query and does not take part in matching', () => {
  const found = search('slot-view-data-effects.ts:78:3');
  assert.match(found.matches[0].path, /slot-view-data-effects\.ts$/);
  assert.deepEqual([found.line, found.column], [78, 3]);
  assert.deepEqual(parseFileQuery('a.ts:'), { terms: ['a.ts'], line: 0, column: 0 });
  assert.deepEqual(parseFileQuery('a.ts:12:'), { terms: ['a.ts'], line: 12, column: 0 });
});

test('highlights name the matched characters of the best alignment', () => {
  const [match] = search('svdata').matches;
  assert.equal(match.positions.map((at) => match.path[at]).join(''), 'svdata');
  const name = match.path.lastIndexOf('/') + 1;
  assert.deepEqual(
    match.positions.map((at) => at - name),
    [0, 5, 10, 11, 12, 13],
  );
});

test('the RFC weights add up on a small path', () => {
  const only = (path: string, query: string, context = {}) =>
    new FileSearch(prepareFileSearch([path]), context).search(query).matches[0].score;
  // Segment start 10 + filename 6, whole match in the filename 20.
  assert.equal(only('x/abc.ts', 'a'), 36);
  // Then b: consecutive 14 + filename 6.
  assert.equal(only('x/abc.ts', 'ab'), 56);
  // After a separator 8, CamelCase 7, each + filename 6 + whole 20.
  assert.equal(only('x/q-a.ts', 'a'), 34);
  assert.equal(only('x/qA.ts', 'a'), 33);
  // Exact stem 40, exact filename 60.
  assert.equal(only('x/a.ts', 'a'), 76);
  assert.equal(only('x/a', 'a'), 96);
  // Outside the filename only the segment start counts.
  assert.equal(only('a/zz', 'a'), 10);
  assert.equal(only('x/abc.ts', 'a', { changed: ['x/abc.ts'] }), 48);
  assert.equal(only('x/abc.ts', 'a', { recent: ['x/abc.ts'] }), 60);
  assert.equal(only('x/abc.ts', 'a', { recent: ['1', '2', '3', 'x/abc.ts'] }), 54);
  const many = Array.from({ length: 30 }, (_, index) => `${index}`);
  assert.equal(only('x/abc.ts', 'a', { recent: [...many, 'x/abc.ts'] }), 40);
});

test('changed and recent files rise', () => {
  const gateway = 'services/gateway/src/index.ts';
  assert.equal(paths('index.ts')[0], gateway);
  assert.equal(paths('index.ts', { changed: ['packages/protocol/src/index.ts'] })[0], FILES[8]);
  assert.equal(paths('index.ts', { changed: [FILES[8]], recent: [gateway] })[0], gateway);
});

test('a longer query searches only the previous matches and finds what a fresh one does', () => {
  const files = prepareFileSearch(FILES);
  const typed = new FileSearch(files);
  for (const query of ['s', 'sv', 'svd', 'svda', 'svda t', 'svda ts', 'svda ts:4']) {
    const found = typed.search(query);
    assert.deepEqual(found, new FileSearch(files).search(query), query);
  }
  assert.ok(typed.scanned < FILES.length);
  typed.search('sv');
  assert.equal(typed.scanned, FILES.length, 'a shorter query starts over');
});

test('non-ASCII names match and keep their positions', () => {
  const files = [
    'docs/İstanbul-Plan.md',
    'docs/日本語/メモ.md',
    'docs/éclair.md',
    'docs/ΟΔΟΣ.md',
    'docs/𐐀.md',
  ].sort();
  const find = (query: string) => new FileSearch(prepareFileSearch(files)).search(query).matches[0];
  assert.equal(find('メモ').path, 'docs/日本語/メモ.md');
  assert.equal(find('écl').path, 'docs/éclair.md');
  assert.equal(find('οδος.md').path, 'docs/ΟΔΟΣ.md');
  assert.equal(find('𐐨.md').path, 'docs/𐐀.md');
  const plan = find('plan');
  assert.equal(plan.positions.map((at) => plan.path[at]).join(''), 'Plan');
});

test('only the best 100 are returned, with the full count', () => {
  const many = Array.from({ length: 5_000 }, (_, index) => `src/file-${index}.ts`).sort();
  const found = new FileSearch(prepareFileSearch(many)).search('file');
  assert.equal(found.matches.length, 100);
  assert.equal(found.total, 5_000);
});

test('a delta turns one sorted list into the other', () => {
  const next = [...FILES.filter((path) => path !== 'README.md'), 'a.ts', 'zz.ts'].sort();
  const delta = diffSortedPaths(FILES, next);
  assert.deepEqual(delta, { added: ['a.ts', 'zz.ts'], removed: ['README.md'] });
  assert.deepEqual(applyPathDelta(FILES, delta), next);
  assert.equal(applyPathDelta(next, delta), undefined, 'a delta for another list is refused');
});

test('a reply merges into the held index, and an unchanged one keeps it', () => {
  const held = { revision: 'r1', source: 'git', truncated: false, full: ['a', 'c'] } as const;
  const base = { ...held, full: [...held.full] };
  const reply = { source: 'git', truncated: false } as const;
  const same = { ...reply, revision: 'r1', delta: { from: 'r1', added: [], removed: [] } };
  assert.equal(mergeWorkspaceIndex(base, same), base);
  assert.deepEqual(
    mergeWorkspaceIndex(base, {
      ...reply,
      revision: 'r2',
      delta: { from: 'r1', added: ['b'], removed: ['a'] },
    }),
    { ...reply, revision: 'r2', full: ['b', 'c'] },
  );
  assert.equal(
    mergeWorkspaceIndex(base, { ...same, delta: { from: 'r0', added: [], removed: [] } }),
    undefined,
  );
  assert.equal(mergeWorkspaceIndex(undefined, same), undefined);
});

test('an @ mention is a word that starts with @, up to the caret', () => {
  assert.deepEqual(fileMentionAt('see @slo', 8), { start: 4, end: 8, query: 'slo' });
  assert.deepEqual(fileMentionAt('@', 1), { start: 0, end: 1, query: '' });
  assert.deepEqual(fileMentionAt('a\n@x y', 4), { start: 2, end: 4, query: 'x' });
  assert.equal(fileMentionAt('me@host', 7), undefined);
  assert.equal(fileMentionAt('@slot', 3), undefined, 'the caret is inside the word');
  assert.equal(fileMentionAt('@slot ', 6), undefined);
});

test('a keystroke over 50,000 paths stays within its budget', (t) => {
  const words = ['apps', 'command', 'slot-view', 'gateway', 'protocol', 'client-cache', 'render'];
  const word = (index: number) => words[index % words.length];
  const files = prepareFileSearch(
    Array.from(
      { length: 50_000 },
      (_, i) => `${word(i)}/${word(i * 5 + 3)}-${i % 97}/${word(i * 3)}-${word(i >> 3)}-${i}.ts`,
    ).sort(),
  );
  const times: number[] = [];
  for (let round = 0; round < 10; round++)
    for (const query of ['svdata', 'slot-view.ts', 'gateway render', 'zzzq']) {
      const searching = new FileSearch(files, {});
      for (let length = 1; length <= query.length; length++) {
        const started = performance.now();
        searching.search(query.slice(0, length));
        times.push(performance.now() - started);
      }
    }
  times.sort((left, right) => left - right);
  const at = (share: number) => times[Math.floor(times.length * share)];
  t.diagnostic(`p50 ${at(0.5).toFixed(1)} ms, p95 ${at(0.95).toFixed(1)} ms`);
  // The median, because a busy CI machine can stall any single search.
  assert.ok(at(0.5) <= 15, `median ${at(0.5)} ms`);
});

test('letters whose lowercase is longer or depends on their place are still found', () => {
  for (const path of ['docs/\u0130stanbul-Plan.md', '\u039f\u0394\u039f\u03a3.md']) {
    const files = new FileSearch(prepareFileSearch([path]), {});
    const name = path.slice(path.lastIndexOf('/') + 1);
    const [match] = files.search(name).matches;
    assert.equal(match?.positions.map((at) => path[at]).join(''), name);
  }
});
