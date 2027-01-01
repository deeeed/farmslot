#!/usr/bin/env tsx
// Live UI proof for computer use (ADR-090): a person works one attended Mac from the slot page of
// Command Center, against a real gateway, node service and cua-driver. The page must show why the
// Mac is blocked, then that it is ready, let the person allow one run, show who holds the screen,
// and stop it. Nothing is mocked; see computer-use.live.mts for the driver itself.
//
//   FARMSLOT_CDP_PORT=9431 bash apps/command-center/scripts/debug-chrome.sh --headless
//   FARMSLOT_CDP_PORT=9431 TSX_TSCONFIG_PATH=services/gateway/tsconfig.json node --import tsx \
//     scripts/runner-validation/computer-use-ui.live.mts [--out <dir>] [--archive <tar.gz>]
import assert from 'node:assert/strict';
import type { ChildProcess } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import type { RuntimeCapabilityAcquireResult } from '@farmslot/protocol';

import { startProofBrowser, watchPageErrors } from './lib/command-center-proof-browser.mjs';
import {
  CAPABILITY,
  MACHINE,
  runningDrivers,
  SLOTS,
  startComputerUseStack,
} from './lib/computer-use-stack.mjs';
import { poll, writeJson } from './lib/isolated-stack.mjs';

const { values } = parseArgs({ options: { out: { type: 'string' }, archive: { type: 'string' } } });
const root = fileURLToPath(new URL('../../', import.meta.url));
const out = path.resolve(root, values.out ?? `temp/computer-use-ui/${Date.now()}`);
await mkdir(out, { recursive: true });
// The stack clears every FARMSLOT_ variable of this process.
const cdpPort = Number(process.env.FARMSLOT_CDP_PORT ?? '9323');
assert.deepEqual(runningDrivers(), [], 'no other computer-use lease may be active on this Mac');

interface Seen {
  status: string;
  text: string;
  blockers: string[];
  outcome: string;
  refused: boolean;
  buttons: string[];
  overflow: number;
}
const SEEN = `const el=all.find(e=>e.matches('[data-testid=computer-use-status]'));if(!el)return null;
  el.scrollIntoView({block:'center'});
  return {status:el.dataset.status,text:el.textContent.replace(/\\s+/g,' ').trim(),
    blockers:[...el.querySelectorAll('li')].map(e=>e.textContent.trim()),
    outcome:el.querySelector('[data-testid=computer-use-outcome]')?.textContent.trim()??'',
    refused:!!el.querySelector('[role=alert]'),
    buttons:[...el.querySelectorAll('button')].map(e=>e.textContent.trim()),
    overflow:el.scrollWidth-el.clientWidth};`;

const children: ChildProcess[] = [];
let page: Awaited<ReturnType<typeof watchPageErrors>> | undefined;
const stack = await startComputerUseStack({
  root,
  evidence: out,
  policy: 'attended',
  ...(values.archive ? { archive: values.archive } : {}),
});
const steps: Record<string, Seen> = {};
try {
  const restoreTeam = await stack.breakPin('teamId');
  await stack.startNode();
  // Approving takes a person's account; the stack's own connection is an automation account.
  const { principal } = await stack.gateway.call<{ principal: { id: string } }>(
    'principal.create',
    {
      subject: { type: 'person', displayName: 'Proof person' },
      roles: [{ role: 'admin', scope: { kind: 'global' } }],
    },
  );
  const { secret } = await stack.gateway.call<{ secret: string }>('credential.issue', {
    principalId: principal.id,
    displayName: 'computer-use-ui',
  });
  const route = `slot/${SLOTS.a}`;
  process.env.FARMSLOT_HOME = stack.home;
  process.env.FARMSLOT_CDP_PORT = String(cdpPort);
  const { cdp, waitFor, shot, dismissNews, uiUrl } = await startProofBrowser({
    repo: root,
    root: path.dirname(stack.home),
    output: out,
    gatewayUrl: `${stack.url}/ws`,
    secret,
    route,
    children,
    cdpPort,
  });
  const open = (hash: string, ...args: string[]) =>
    // A cold Vite server can outlast the helper's own wait; the next step fails if it never loads.
    cdp('goto', hash, ...args).catch((error: unknown) => console.warn(String(error)));
  // Command Center itself moves to Doctor when it first connects.
  await open('doctor', '--new');
  const onDoctor = (label: string, body: string) =>
    poll(label, async () => (await cdp('eval', 'doctor', body)) === true || undefined, 45_000);
  await onDoctor(
    'the sign-in form',
    "return !!document.querySelector('.auth-card,#connection-form,.onboarding-connect');",
  );
  // Trading a person's credential for a device session can outlast `login`, so its answer is not read.
  await cdp('login', 'doctor');
  await onDoctor(
    'the person to be signed in',
    "return document.querySelector('farm-app')?.connection === 'connected';",
  );
  await open(`${route}?activity=info`);
  page = await watchPageErrors(uiUrl);
  page.reload();

  const see = async (name: string, ok: (seen: Seen) => boolean) => {
    const seen = await waitFor<Seen | null>(
      SEEN,
      (value) => value !== null && (value.refused || ok(value)),
      name,
    );
    assert(seen);
    assert.equal(seen.refused, false, `${name}: ${seen.outcome}`);
    await dismissNews();
    await shot(name);
    assert.ok(seen.overflow <= 0, `${name}: nothing is cut off`);
    steps[name] = seen;
    console.log(`ok ${name}: ${seen.text}`);
    return seen;
  };
  const click = (id: string) => cdp('click', route, `[data-testid=computer-use-${id}]`);
  const acquire = () =>
    stack.gateway.call<RuntimeCapabilityAcquireResult>('runtime.capability.acquire', {
      slotId: SLOTS.a,
      capabilityId: CAPABILITY,
      ownerRunId: stack.runs.a,
      proofRequirement: { capabilityId: CAPABILITY, reason: 'UI proof', mode: 'mutating' },
      revalidateHealth: true,
    });

  const blocked = await see(
    'blocked',
    ({ status, blockers }) => status === 'blocked' && blockers.length > 0,
  );
  assert.match(blocked.blockers.join('\n'), /is not signed by team/);

  await restoreTeam();
  await click('check');
  await see('ready', ({ status, outcome }) => status === 'ready' && outcome.includes('is ready'));

  const early = await acquire();
  assert.equal(early.ok, false, 'an attended Mac refuses a run nobody allowed');
  assert.match(JSON.stringify(early), /a person must approve run/);
  await assert.rejects(
    stack.gateway.call('computerUse.approve', { machine: MACHINE, runId: stack.runs.a }),
    /Sign in as a person to allow computer use/,
    'an automation account cannot allow a run',
  );
  await click('approve');
  await see('allowed', ({ outcome }) => outcome.startsWith('This run may use the screen once'));

  const allowed = await acquire();
  assert(allowed.ok, JSON.stringify(allowed));
  const held = await see('held', ({ text }) => text.includes('In use'));
  assert.ok(held.text.includes(stack.runs.a), 'the page names the run that holds the screen');
  assert.ok(!held.buttons.includes('Allow this run once'));
  assert.equal(held.outcome, '', 'the used approval is no longer offered');
  assert.equal(runningDrivers().length, 1);

  await click('revoke');
  await see('confirm', ({ buttons }) => buttons.includes('Press again to stop'));
  assert.equal(runningDrivers().length, 1, 'one press stops nothing');
  await click('revoke');
  await see(
    'stopped',
    ({ text, outcome }) =>
      outcome.startsWith('Stopped.') &&
      text.includes('Held by nobody') &&
      text.includes('a person stopped it'),
  );
  assert.deepEqual(runningDrivers(), [], 'the stop button ends the driver');
  assert.equal((await acquire()).ok, false, 'the approval covered one lease only');

  page.resize(375, 812);
  await see('narrow', ({ status }) => status === 'ready');
  await click('approve');
  await see('narrow-allowed', ({ outcome }) => outcome.startsWith('This run may use'));
  await click('revoke');
  await see('narrow-confirm', ({ buttons }) => buttons.includes('Press again to stop'));
  await click('revoke');
  await see('narrow-stopped', ({ outcome }) => outcome.startsWith('Nothing was controlling'));
  const cancelled = await acquire();
  assert.equal(cancelled.ok, false, 'a stop also cancels an approval nobody used yet');
  assert.match(JSON.stringify(cancelled), /a person must approve run/);
  assert.deepEqual(page.errors, [], 'no page errors');
  await writeJson(path.join(out, 'result.json'), { pass: true, steps });
  console.log(`PASS; screenshots in ${out}`);
} finally {
  page?.close();
  for (const child of children) child.kill('SIGTERM');
  await stack.cleanup();
}
// Everything is stopped, but the slot page's terminal and fleet watches keep this process alive.
process.exit(0);
