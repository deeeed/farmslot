import assert from 'node:assert/strict';
import test from 'node:test';

import {
  applyNativeSessionLinksUpdate,
  emptyNativeSessionWorkLinks,
  mergeNativeSessionAutoLinks,
  NATIVE_SESSION_LINK_CAPS,
  type NativeSessionPrLink,
  normalizeNativeSessionEnv,
  normalizeNativeSessionHierarchy,
  normalizeNativeSessionWorkLinks,
  parseNativeSessionAttributionClaim,
  sortNativeSessionPrs,
} from '../src/index.js';

const AT = '2026-12-17T00:00:00.000Z';
const SESSION = '11111111-1111-4111-8111-111111111111';

test('work links dedupe by canonical identity across case and default host', () => {
  const parsed = normalizeNativeSessionWorkLinks(
    {
      prs: [
        { repo: 'deeeed/farmslot', number: 3012 },
        { host: 'GitHub.com', repo: 'Deeeed/Farmslot', number: 3012, role: 'created' },
      ],
      tickets: [
        { tracker: 'jira', key: 'mm-12' },
        { tracker: 'JIRA', key: 'MM-12' },
      ],
      runIds: ['run-1', 'run-1'],
      dropIds: ['d1', 'd1', 'd2'],
    },
    AT,
  );
  assert.equal(parsed.ok, true);
  assert.ok(parsed.ok && parsed.value);
  const links = parsed.value;
  assert.equal(links.prs.length, 1);
  assert.equal(links.prs[0]?.url, 'https://github.com/deeeed/farmslot/pull/3012');
  assert.equal(links.prs[0]?.source, 'manual');
  assert.equal(links.tickets.length, 1);
  assert.deepEqual(links.runIds, ['run-1']);
  assert.deepEqual(links.dropIds, ['d1', 'd2']);
});

test('caller overflow is rejected with an explicit error, never truncated', () => {
  const prs = Array.from({ length: NATIVE_SESSION_LINK_CAPS.prs + 1 }, (_, index) => ({
    repo: 'deeeed/farmslot',
    number: index + 1,
  }));
  const parsed = normalizeNativeSessionWorkLinks({ prs }, AT);
  assert.equal(parsed.ok, false);
  assert.match(parsed.ok ? '' : parsed.error, /prs exceeds the per-session cap of 20/);
  const atCap = normalizeNativeSessionWorkLinks({ prs: prs.slice(1) }, AT);
  assert.equal(atCap.ok && atCap.value?.prs.length, NATIVE_SESSION_LINK_CAPS.prs);
});

test('invalid link input and unknown fields are rejected', () => {
  for (const input of [
    { prs: [{ repo: 'not a repo', number: 1 }] },
    { prs: [{ repo: 'a/b', number: 0 }] },
    { prs: [{ repo: 'a/b', number: 1, url: 'http://insecure' }] },
    { tickets: [{ tracker: 'jira', key: 'bad key' }] },
    { branch: 'two\nlines' },
    { surprise: true },
  ])
    assert.equal(normalizeNativeSessionWorkLinks(input, AT).ok, false, JSON.stringify(input));
});

test('auto overflow is durable, deduped, promoted into free room, and dropped on dismissal', () => {
  const current = { workLinks: emptyNativeSessionWorkLinks(), dismissedAutoLinks: ['dropIds:d1'] };
  const dropIds = Array.from({ length: NATIVE_SESSION_LINK_CAPS.dropIds + 3 }, (_, i) => `d${i}`);
  const merged = mergeNativeSessionAutoLinks(current, { dropIds }, AT);
  assert.equal(merged.workLinks.dropIds.includes('d1'), false);
  assert.equal(merged.workLinks.dropIds.length, NATIVE_SESSION_LINK_CAPS.dropIds);
  const parked = [
    `d${NATIVE_SESSION_LINK_CAPS.dropIds + 1}`,
    `d${NATIVE_SESSION_LINK_CAPS.dropIds + 2}`,
  ];
  assert.deepEqual(merged.autoOverflow.dropIds, parked);
  const again = mergeNativeSessionAutoLinks(merged, { dropIds: parked }, AT);
  assert.deepEqual(again.autoOverflow.dropIds, parked);
  // Freeing room promotes the oldest overflow link; dismissing an overflow link removes it for good.
  const freed = applyNativeSessionLinksUpdate(
    again,
    { remove: { dropIds: ['d0', parked[1]] } },
    AT,
  );
  assert.ok(freed.ok);
  assert.equal(freed.value.workLinks.dropIds.at(-1), parked[0]);
  assert.deepEqual(freed.value.autoOverflow.dropIds, []);
  assert.ok(freed.value.dismissedAutoLinks.includes(`dropIds:${parked[1]}`));
});

test('one update can replace a listed link while overflow waits for leftover room', () => {
  const dropIds = Array.from({ length: NATIVE_SESSION_LINK_CAPS.dropIds + 1 }, (_, i) => `d${i}`);
  const full = mergeNativeSessionAutoLinks(
    { workLinks: emptyNativeSessionWorkLinks(), dismissedAutoLinks: [] },
    { dropIds },
    AT,
  );
  assert.deepEqual(full.autoOverflow.dropIds, [`d${NATIVE_SESSION_LINK_CAPS.dropIds}`]);
  const replaced = applyNativeSessionLinksUpdate(
    full,
    { remove: { dropIds: ['d0'] }, add: { dropIds: ['manual-drop'] } },
    AT,
  );
  assert.ok(replaced.ok, replaced.ok ? '' : replaced.error);
  assert.equal(replaced.value.workLinks.dropIds.length, NATIVE_SESSION_LINK_CAPS.dropIds);
  assert.equal(replaced.value.workLinks.dropIds.at(-1), 'manual-drop');
  assert.deepEqual(replaced.value.autoOverflow.dropIds, [`d${NATIVE_SESSION_LINK_CAPS.dropIds}`]);
});

test('removing an auto link dismisses it; a manual re-add clears the dismissal', () => {
  const auto = mergeNativeSessionAutoLinks(
    { workLinks: emptyNativeSessionWorkLinks(), dismissedAutoLinks: [] },
    { prs: [{ host: 'github.com', repo: 'a/b', number: 7, url: 'https://github.com/a/b/pull/7' }] },
    AT,
  );
  const removed = applyNativeSessionLinksUpdate(
    auto,
    { remove: { prs: [{ repo: 'a/b', number: 7 }] } },
    AT,
  );
  assert.ok(removed.ok);
  assert.deepEqual(removed.value.dismissedAutoLinks, ['prs:github.com/a/b#7']);
  const reAuto = mergeNativeSessionAutoLinks(
    removed.value,
    { prs: [{ host: 'github.com', repo: 'a/b', number: 7, url: 'https://github.com/a/b/pull/7' }] },
    AT,
  );
  assert.equal(reAuto.workLinks.prs.length, 0);
  const manual = applyNativeSessionLinksUpdate(
    removed.value,
    { add: { prs: [{ repo: 'a/b', number: 7 }] } },
    AT,
  );
  assert.ok(manual.ok);
  assert.equal(manual.value.workLinks.prs[0]?.source, 'manual');
  assert.deepEqual(manual.value.dismissedAutoLinks, []);
});

test('hierarchy and attribution claims require lowercase session UUIDs', () => {
  assert.equal(normalizeNativeSessionHierarchy({ parentSessionId: 'nope' }).ok, false);
  assert.equal(
    normalizeNativeSessionHierarchy({ parentSessionId: 'AAAAAAAA-1111-4111-8111-111111111111' }).ok,
    false,
  );
  const hierarchy = normalizeNativeSessionHierarchy({
    parentSessionId: SESSION,
    spawnedBy: 'copilot',
    laneLabel: ' lane 2 ',
  });
  assert.deepEqual(hierarchy, {
    ok: true,
    value: { parentSessionId: SESSION, spawnedBy: 'copilot', laneLabel: 'lane 2' },
  });
  assert.deepEqual(parseNativeSessionAttributionClaim({ sessionId: SESSION }), {
    ok: true,
    value: { sessionId: SESSION, executionNodeId: 'local' },
  });
  assert.equal(parseNativeSessionAttributionClaim({ sessionId: '../x' }).ok, false);
});

test('launch env cannot override the server-injected session identity', () => {
  for (const key of ['FARMSLOT_NATIVE_SESSION_ID', 'FARMSLOT_NATIVE_EXECUTION_NODE_ID']) {
    const result = normalizeNativeSessionEnv({ [key]: SESSION });
    assert.equal(result.ok, false);
    assert.match(result.ok ? '' : result.error, /reserved and cannot be overridden/);
  }
});

test('PR pills put open PRs first, then the ones the session opened, then the newest', () => {
  const pr = (number: number, day: number, extra: Partial<NativeSessionPrLink> = {}) => ({
    host: 'github.com',
    repo: 'deeeed/farmslot',
    number,
    url: `https://github.com/deeeed/farmslot/pull/${number}`,
    source: 'auto' as const,
    attachedAt: `2026-12-${String(day).padStart(2, '0')}T00:00:00.000Z`,
    ...extra,
  });
  const stored = [
    pr(1, 1, { role: 'created' }),
    pr(2, 9, { role: 'linked' }),
    pr(3, 5, { role: 'created' }),
    pr(4, 8, { role: 'created', finished: true }),
    pr(5, 5, { role: 'created' }),
    pr(6, 2),
  ];
  assert.deepEqual(
    sortNativeSessionPrs(stored).map(({ number }) => number),
    [5, 3, 1, 2, 6, 4],
  );
  // Stored links keep the order they were attached in.
  assert.deepEqual(
    stored.map(({ number }) => number),
    [1, 2, 3, 4, 5, 6],
  );
});

test('proof that the session opened a PR upgrades an automatic link and nothing else', () => {
  const add = (role: 'created' | 'linked') => ({
    prs: [
      { host: 'github.com', repo: 'a/b', number: 7, url: 'https://github.com/a/b/pull/7', role },
    ],
  });
  const empty = { workLinks: emptyNativeSessionWorkLinks(), dismissedAutoLinks: [] };
  const linked = mergeNativeSessionAutoLinks(empty, add('linked'), AT);
  const created = mergeNativeSessionAutoLinks(linked, add('created'), AT);
  assert.deepEqual(
    created.workLinks.prs.map(({ role }) => role),
    ['created'],
  );
  assert.equal(
    mergeNativeSessionAutoLinks(created, add('linked'), AT).workLinks.prs[0]?.role,
    'created',
  );
  // Also past the cap, where links are parked.
  const parked = { ...empty, autoOverflow: linked.workLinks };
  const upgraded = mergeNativeSessionAutoLinks(parked, add('created'), AT);
  assert.equal(upgraded.autoOverflow.prs[0]?.role, 'created');
  // A person's own link keeps what they said about it.
  const manual = applyNativeSessionLinksUpdate(empty, { add: add('linked') }, AT);
  assert.ok(manual.ok);
  assert.equal(
    mergeNativeSessionAutoLinks(manual.value, add('created'), AT).workLinks.prs[0]?.role,
    'linked',
  );
});

test('a hierarchy keeps only an explicit parentNotify opt-out', () => {
  const read = (parentNotify?: unknown) =>
    normalizeNativeSessionHierarchy({ parentSessionId: SESSION, parentNotify });
  assert.deepEqual(read(false), {
    ok: true,
    value: { parentSessionId: SESSION, parentNotify: false },
  });
  assert.deepEqual(read(true), { ok: true, value: { parentSessionId: SESSION } });
  assert.equal(read('no').ok, false);
});
