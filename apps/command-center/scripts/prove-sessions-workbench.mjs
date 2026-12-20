// The `#sessions` workbench layers (ADR-080 A2), end to end: a private gateway, a local native
// host on the fixture runner, a node daemon with its own tmux server, and real pointer and key
// input in a browser at 1280x860 and 375x812. Never touches the operator gateway or tmux.
// Run: FARMSLOT_CDP_PORT=<port> node --import tsx apps/command-center/scripts/prove-sessions-workbench.mjs
// WORKBENCH_PROOF_OUTPUT keeps screenshots and results.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

import {
  base,
  fixture,
  log,
  open,
  resize,
  runProof,
  tmux,
  until,
} from './lib/sessions-proof-stack.mjs';

const STATE = `const banner=id('workbench-attention-banner');
  return {workbench:all.some(e=>e.tagName==='SESSIONS-WORKBENCH'),classic:Boolean(named('BUTTON','Active Runs')),
    title:text(id('workbench-inspector-title')),banner:text(banner),
    links:ids('workbench-tmux-link').map(text),
    task:text(id('workbench-chat-task')),checklist:text(id('workbench-pane-checklist')),
    ledger:text(id('workbench-pane-ac-ledger')),
    approve:id('native-approve')?.disabled===false,openRun:id('workbench-open-run')?.getAttribute('href'),
    tabs:all.filter(e=>e.getAttribute('role')==='tab'&&shown(e)).map(text)};`;

const decisions = () => {
  const file = path.join(fixture.cwd, 'decisions');
  return existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n') : [];
};

/** Passive chat -> Task layer, linked pane, and a live approval. */
async function chatLayers({ drive, chat, call, resume }, name) {
  const { click, type, reach, shot } = drive;
  const tab = (pane) => click(`id('workbench-tab-${pane}')`);
  await reach((s) => s.title === 'workbench-proof' && s.tabs.length > 0, `${name} chat`);
  if (name === 'desktop') {
    await click("named('SUMMARY','Attach a checklist')");
    await type("all.find(e=>e.name==='checklist')", '- [ ] Reproduce\n- [ ] Fix\n');
    await type("all.find(e=>e.name==='criteria')", 'The total is right');
    await click("named('BUTTON','Attach checklist')");
    await reach((s) => s.tabs.includes('Checklist'), 'checklist tab');
    await tab('checklist');
    const waiting = await reach((s) => s.task.includes('attaches on next resume'), 'not bound yet');
    assert.match(waiting.checklist, /Checklist \(0\/2\)/);
    await shot('desktop-1-attaches-on-next-resume');

    await resume();
    await reach((s) => s.task.startsWith('attached'), 'bound after resume');
    const dir = path.join(fixture.cwd, '.farmslot/session-task', chat.id);
    for (const step of ['start', '1'])
      execFileSync(path.join(dir, 'mark'), [step], {
        cwd: fixture.cwd,
        env: { ...base, FARMSLOT_TASK_DIR: dir },
        stdio: 'pipe',
      });
    await reach((s) => s.checklist.includes('Checklist (1/2)'), 'marked step shows by itself');
    await shot('desktop-2-marked');
    await tab('ac-ledger');
    await reach((s) => s.ledger.includes('no verdict'), 'criteria wait for the engine');

    await tab('chat');
    await click("named('SUMMARY','Link a tmux pane')");
    await type("all.find(e=>e.name==='tmuxSession')", 'wb-metro');
    await type("all.find(e=>e.name==='label')", 'Metro');
    await click("named('BUTTON','Link pane')");
    await reach((s) => s.links[0]?.includes('live'), 'linked pane is live');
    await shot('desktop-3-linked-live');
    tmux('respawn-pane', '-k', '-t', 'wb-metro', 'true');
    await reach((s) => s.links[0]?.includes('dead'), 'ended pane shows dead');
  } else {
    await tab('chat');
    const shown = await reach((s) => s.links.length === 1, 'phone linked pane');
    assert.match(shown.links[0], /Metro dead/);
    await shot('phone-1-linked-dead');
    await tab('checklist');
    await reach((s) => s.checklist.includes('(1/2)'), 'phone checklist');
    await shot('phone-2-checklist');
  }

  const before = decisions().length;
  await call('native.session.send', { text: 'approval', commandId: crypto.randomUUID() });
  const asked = await reach((s) => s.approve, `${name} approval`);
  assert.match(asked.banner, /fixture tool/, 'the proposed action is shown');
  await shot(`${name}-4-approval`);
  await click(name === 'desktop' ? "id('native-approve')" : "id('native-deny')");
  await until(() => decisions().length === before + 1, 'answer reached the runner');
  await reach((s) => !s.approve && !s.banner, `${name} banner gone`);
  log(`${name} chat layers`, decisions().at(-1));
}

async function runAttention({ page, drive, runs, client }, name) {
  const { click, reach, shot } = drive;
  const visit = (id) => open({ page }, `#sessions?sel=${encodeURIComponent(`run:${id}`)}`);

  await visit(runs.gate);
  const gate = await reach((s) => s.banner.includes('Wrong app'), `${name} gate`);
  assert.equal(gate.openRun, `#run/${runs.gate}`);
  assert.match(gate.banner, /material to review/);
  await shot(`${name}-5-gate`);

  await visit(runs.quarantined);
  await reach((s) => s.banner.includes('is quarantined'), `${name} quarantine`);
  await shot(`${name}-6-quarantine`);
  if (name === 'desktop') {
    // No such device exists here, so a real cleanup cannot succeed and must not claim to.
    await click("id('workbench-retry-clean')");
    const still = await reach((s) => /Still waiting|Not answered/.test(s.banner), 'cleanup fails');
    log('quarantine answer', still.banner.slice(-160));
  }

  await visit(runs.decision);
  if (name === 'desktop') {
    await reach((s) => s.banner.includes('The worker stopped'), 'decision');
    await shot('desktop-7-decision');
    await click("id('workbench-decision-dismiss')");
    await reach((s) => !s.banner, 'decision answered');
    const { run } = await client.call('run.get', { runId: runs.decision });
    assert.equal(run.decisions[0].resolvedAction, 'dismiss');
  } else await reach((s) => s.title !== '' && !s.banner, 'answered decision stays answered');
  log(`${name} run attention`);
}

/** The workbench opens by itself; the classic view is one click away, and one click back. */
async function defaultView({ page, drive }) {
  const { click, reach } = drive;
  const saved = () => page.evaluate("localStorage.getItem('farmslot:sessions-workbench')");
  await open({ page }, '#sessions');
  await reach((s) => s.workbench && !s.classic, 'workbench by default');
  assert.equal(await saved(), null, 'nothing was turned on');
  await click("id('sessions-workbench-classic-btn')");
  await reach((s) => s.classic && !s.workbench, 'classic view');
  assert.equal(await saved(), 'false');
  await click("id('sessions-workbench-enable-btn')");
  await reach((s) => s.workbench && !s.classic, 'workbench again');
  assert.equal(await saved(), 'true');
  log('workbench by default, classic and back');
}

async function prove({ client, create, page, drive, runs }) {
  const named = { name: 'workbench-proof' };
  const { session: chat } = await until(() => create(named), 'native host', 90_000);
  const call = (method, params) =>
    client.call(method, { sessionId: chat.id, executionNodeId: 'local', ...params });
  const resume = async () => {
    await call('native.session.close', {});
    const { session } = await create({ resumeSessionId: chat.nativeSessionId });
    assert.equal(session.id, chat.id);
    assert.notEqual(session.generation, chat.generation);
  };

  const key = `native:local/${chat.id}`;
  for (const [name, width, height, mobile] of [
    ['desktop', 1280, 860, false],
    ['phone', 375, 812, true],
  ]) {
    await resize(page, width, height, mobile);
    if (name === 'desktop') await defaultView({ page, drive });
    await open({ page }, `#sessions?sel=${encodeURIComponent(key)}`);
    await chatLayers({ drive, chat, call, resume }, name);
    await runAttention({ page, drive, runs, client }, name);
  }
}

await runProof('apps/command-center/scripts/sessions-workbench-proof-fixture.mts', STATE, prove);
