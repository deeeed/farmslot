// Fleet health end to end on the built bundle: a private gateway, a real node daemon and one pool
// machine that never connects. The Fleet pill opens the Doctor, whose cards, filters and Recheck
// are driven by real clicks; then the node is stopped and the open page must show it unasked.
// Run: yarn --cwd apps/command-center/ui build
//      FARMSLOT_CDP_PORT=<port> node --import tsx apps/command-center/scripts/prove-fleet-health.mjs
// WORKBENCH_PROOF_OUTPUT keeps screenshots and results.
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import path from 'node:path';

import { log, open, resize, runProof, temporary, until } from './lib/sessions-proof-stack.mjs';

const machine = hostname();
const ABSENT = 'proof-absent';

const STATE = `const pill=id('fleet-health-pill');
  const cards=all.filter(e=>/^fleet-health-node-/.test(e.dataset?.testid??'')&&shown(e));
  return {
    pill:text(pill),severity:pill?.dataset.severity??'',
    checked:text(id('fleet-health-checked')),gateway:text(id('fleet-health-gateway')),
    recheck:text(id('fleet-health-recheck')),
    nodes:cards.map(e=>e.dataset.testid.slice('fleet-health-node-'.length)),
    cards:Object.fromEntries(cards.map(e=>[e.dataset.testid.slice('fleet-health-node-'.length),text(e)])),
    facts:all.filter(e=>e.dataset?.fact&&shown(e)&&e.closest('[data-testid^=fleet-health-node-]')).map(e=>e.dataset.fact),
    incidents:text(id('fleet-health-incidents')),
    doctorSections:all.filter(e=>e.classList?.contains('section-title')&&shown(e)).length,
  };`;

async function prove({ client, page, drive }) {
  const { click, reach, shot } = drive;
  await resize(page, 1280, 900, false);
  writeFileSync(
    path.join(temporary, 'pool', 'absent.json'),
    JSON.stringify({ machine: ABSENT, host: 'localhost', slots: [] }),
  );
  await until(async () => {
    const { snapshot } = await client.call('fleet.health.refresh', { tier: 'fast' });
    return snapshot.nodes.length === 2 && snapshot.gateway.connectedNodes === 1;
  }, 'one connected and one absent node');

  await open({ page }, '#fleet');
  const fleet = await reach((s) => s.pill === 'Gateway + 1/2 Nodes', 'Fleet pill');
  assert.equal(fleet.severity, 'degraded', 'an absent node degrades the fleet');
  await shot('1-fleet-pill');
  await click("id('fleet-health-pill')");
  const doctor = await reach((s) => s.nodes.length === 2 && s.doctorSections > 0, 'Doctor');
  assert.equal(doctor.hash.split('?')[0], '#doctor');
  assert.equal(doctor.nodes[0], ABSENT, 'the worst node comes first');
  assert.match(doctor.gateway, /Gateway v.*protocol .*up /);
  log('pill opens the Doctor');

  await click("id('fleet-health-recheck')");
  await reach((s) => s.recheck === 'Checking…', 'Recheck runs');
  const rechecked = await reach(
    (s) => s.recheck === 'Recheck now' && !/not yet/.test(s.checked),
    'parity checked',
    90_000,
  );
  await click(`id('fleet-health-node-${machine}').querySelector('button')`);
  const expanded = await reach((s) => s.facts.length > 0, 'expanded node');
  for (const fact of ['build', 'load', 'capture-helper'])
    assert.ok(expanded.facts.includes(fact), fact);
  assert.match(expanded.hash, /healthNodes=/);
  await shot('2-doctor');
  log('recheck and node card', expanded.cards[machine]);

  await click("id('fleet-health-filter-degraded')");
  const degraded = await reach((s) => /healthFilter=degraded/.test(s.hash), 'degraded filter');
  assert.ok(degraded.nodes.includes(ABSENT));
  await click("id('fleet-health-filter-healthy')");
  await reach((s) => !s.nodes.includes(ABSENT), 'healthy filter');
  await page.evaluate('history.back()');
  await reach((s) => s.nodes.includes(ABSENT), 'Back restores the filter');
  await click("id('fleet-health-filter-all')");
  await reach((s) => s.nodes.length === 2, 'all nodes');

  const { nodes } = await client.call('nodes.list', {});
  process.kill(nodes.find((node) => node.machine === machine).pid, 'SIGTERM');
  const stopped = await reach(
    (s) =>
      s.incidents.includes(`${machine} disconnected`) &&
      s.cards[machine].includes('Node is offline'),
    'the disconnect arrives without a reload',
  );
  await shot('3-disconnected');
  await resize(page, 390, 844, true);
  await shot('4-phone');
  await open({ page }, '#fleet');
  await reach((s) => s.pill === 'Gateway + 0/2 Nodes', 'pill after the disconnect');
  return { fleet, rechecked, stopped };
}

await runProof('apps/command-center/scripts/sessions-workbench-proof-fixture.mts', STATE, prove, {
  built: true,
});
