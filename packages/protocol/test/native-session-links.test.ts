import assert from 'node:assert/strict';
import test from 'node:test';

import {
  applyNativeSessionLinksUpdate,
  emptyNativeSessionWorkLinks,
  mergeNativeSessionAutoLinks,
  NATIVE_SESSION_LINK_CAPS,
  normalizeNativeSessionEnv,
  normalizeNativeSessionHierarchy,
  normalizeNativeSessionWorkLinks,
  parseNativeSessionAttributionClaim,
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

test('auto links skip dismissed identities and report overflow instead of dropping it', () => {
  const current = { workLinks: emptyNativeSessionWorkLinks(), dismissedAutoLinks: ['dropIds:d1'] };
  const dropIds = Array.from({ length: NATIVE_SESSION_LINK_CAPS.dropIds + 2 }, (_, i) => `d${i}`);
  const merged = mergeNativeSessionAutoLinks(current, { dropIds }, AT);
  assert.equal(merged.workLinks.dropIds.includes('d1'), false);
  assert.equal(merged.workLinks.dropIds.length, NATIVE_SESSION_LINK_CAPS.dropIds);
  assert.deepEqual(merged.overflow.dropIds, [`d${NATIVE_SESSION_LINK_CAPS.dropIds + 1}`]);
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
