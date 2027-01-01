import assert from 'node:assert/strict';
import test from 'node:test';

import {
  foreignSearchMetadata,
  matchesWorkbenchQuery,
  normalizeRuntimeCapabilityClaimsParams,
  normalizeWorkbenchGetParams,
  normalizeWorkbenchListParams,
  parseWorkbenchRowKey,
  parseWorkbenchSearchQuery,
  WORKBENCH_FACET_FIELD,
  WORKBENCH_KIND_FIELD,
  WORKBENCH_PANE_FIELD,
  WORKBENCH_SEL_FIELD,
  type WorkbenchRecord,
  workbenchRowKey,
} from '../src/index.js';
import { validViewRoute } from '../src/surfaces/view-links.js';

const UUID = '11111111-2222-3333-4444-555555555555';

test('workbenchRowKey and parseWorkbenchRowKey round-trip all three entity kinds', () => {
  const runKey = workbenchRowKey({ entity: 'run', runId: 'run-abc_1' });
  assert.equal(runKey, 'run:run-abc_1');
  assert.deepEqual(parseWorkbenchRowKey(runKey), { entity: 'run', runId: 'run-abc_1' });

  const nativeKey = workbenchRowKey({
    entity: 'native',
    executionNodeId: 'macpro',
    sessionId: UUID,
  });
  assert.equal(nativeKey, `native:macpro/${UUID}`);
  assert.deepEqual(parseWorkbenchRowKey(nativeKey), {
    entity: 'native',
    executionNodeId: 'macpro',
    sessionId: UUID,
  });

  const terminalKey = workbenchRowKey({
    entity: 'terminal',
    executionNodeId: 'mini',
    tmuxSession: 'dev-shell',
  });
  assert.equal(terminalKey, 'terminal:mini/dev-shell');
  assert.deepEqual(parseWorkbenchRowKey(terminalKey), {
    entity: 'terminal',
    executionNodeId: 'mini',
    tmuxSession: 'dev-shell',
  });

  for (const tmuxSession of ['build log', 'team/build', '_x', '日本', 'trailing ', 'x'.repeat(400)])
    assert.deepEqual(parseWorkbenchRowKey(`terminal:mini/${tmuxSession}`), {
      entity: 'terminal',
      executionNodeId: 'mini',
      tmuxSession,
    });

  // Invalid keys fail closed
  assert.equal(parseWorkbenchRowKey('terminal:mini/'), null);
  assert.equal(parseWorkbenchRowKey('terminal:bad node/build'), null);
  assert.equal(parseWorkbenchRowKey('native:local/NOT-A-UUID'), null);
  assert.equal(
    parseWorkbenchRowKey('native:local/11111111-2222-3333-4444-555555555555/extra'),
    null,
  );
  assert.equal(parseWorkbenchRowKey('unknown:abc'), null);
  assert.equal(parseWorkbenchRowKey('run:bad\nline'), null);
});

test('parseWorkbenchSearchQuery parses ADR-079 qualifiers plus kind: and lease:', () => {
  const ok = parseWorkbenchSearchQuery(
    'kind:lead lease:ios-sim-1 repo:deeeed/farmslot pr:#42 state:active fix bug',
  );
  assert.equal(ok.ok, true);
  if (!ok.ok) return;
  assert.equal(ok.value.kind, 'lead');
  assert.equal(ok.value.lease, 'ios-sim-1');
  assert.equal(ok.value.repo, 'deeeed/farmslot');
  assert.deepEqual(ok.value.pr, { number: 42 });
  assert.equal(ok.value.state, 'active');
  assert.deepEqual(ok.value.text, ['fix', 'bug']);

  const badKind = parseWorkbenchSearchQuery('kind:bogus');
  assert.equal(badKind.ok, false);

  const dupLease = parseWorkbenchSearchQuery('lease:holder lease:waiter');
  assert.equal(dupLease.ok, false);
});

test('RPC parameter normalizers enforce strict A5.5 bounds', () => {
  const listOk = normalizeWorkbenchListParams({ facet: 'needs-you', kind: 'run', limit: 100 });
  assert.equal(listOk.ok, true);
  assert.equal(normalizeWorkbenchListParams({ limit: 101 }).ok, false);
  assert.equal(normalizeWorkbenchListParams({ limit: 0 }).ok, false);
  assert.equal(normalizeWorkbenchListParams({ unknown: 1 }).ok, false);

  const getOk = normalizeWorkbenchGetParams({ key: `native:local/${UUID}` });
  assert.equal(getOk.ok, true);
  assert.equal(normalizeWorkbenchGetParams({ key: 'invalid' }).ok, false);

  const claimsOk = normalizeRuntimeCapabilityClaimsParams({
    machine: 'macpro',
    limit: 50,
    waitersPerClaim: 10,
  });
  assert.equal(claimsOk.ok, true);
  assert.equal(normalizeRuntimeCapabilityClaimsParams({ limit: 51 }).ok, false);
  assert.equal(normalizeRuntimeCapabilityClaimsParams({ waitersPerClaim: 11 }).ok, false);
  assert.equal(normalizeRuntimeCapabilityClaimsParams({ machine: 'bad host!' }).ok, false);
});

test('workbench URL view fields round-trip through validViewRoute', () => {
  const params = new URLSearchParams();
  WORKBENCH_KIND_FIELD.write(params, 'all');
  WORKBENCH_FACET_FIELD.write(params, 'all');
  WORKBENCH_SEL_FIELD.write(params, '');
  WORKBENCH_PANE_FIELD.write(params, '');
  // The facet marks an address as a workbench view, so it is the one field written at its default.
  assert.equal(params.toString(), 'facet=all');

  WORKBENCH_KIND_FIELD.write(params, 'run');
  WORKBENCH_FACET_FIELD.write(params, 'needs-you');
  WORKBENCH_SEL_FIELD.write(params, `native:local/${UUID}`);
  WORKBENCH_PANE_FIELD.write(params, 'pipeline');
  assert.equal(WORKBENCH_KIND_FIELD.read(params), 'run');
  assert.equal(WORKBENCH_FACET_FIELD.read(params), 'needs-you');
  assert.equal(WORKBENCH_SEL_FIELD.read(params), `native:local/${UUID}`);
  assert.equal(WORKBENCH_PANE_FIELD.read(params), 'pipeline');

  assert.equal(
    validViewRoute(
      `#sessions?kind=run&facet=needs-you&sel=native:local/${UUID}&pane=pipeline&sessionGroup=project&sessionQuery=hello`,
    ),
    true,
  );
});

test('extra search text answers words, never the prompt: qualifier', () => {
  const record: WorkbenchRecord = {
    key: 'terminal:macpro/demo',
    ref: { entity: 'terminal', executionNodeId: 'macpro', tmuxSession: 'demo' },
    archetype: 'terminal',
    title: 'demo',
    roles: {},
    executionCount: 1,
    links: { prs: [], prCount: 0, ticketCount: 0, runCount: 0, dropCount: 0 },
    tmuxLinkCount: 0,
    attention: { descendantCount: 0 },
    leases: [],
    leasesOverflow: false,
    layers: { passive: { failingChecks: 0 } },
    updatedAt: '2026-12-18T10:00:00.000Z',
    revision: 'r1',
  };
  const fields = { ...foreignSearchMetadata('active'), extraText: ['/w/storefront', 'vim'] };
  const matches = (raw: string) => {
    const query = parseWorkbenchSearchQuery(raw);
    assert.ok(query.ok);
    return matchesWorkbenchQuery(record, fields, query.value);
  };
  assert.equal(matches('demo Storefront vim'), true);
  assert.equal(matches('storefront emacs'), false);
  assert.equal(matches('prompt:storefront'), false);
});
