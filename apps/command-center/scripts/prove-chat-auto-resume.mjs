// Auto-resume of rate-limited chats, end to end: a private gateway and native host, a scripted
// Codex whose account runs out and resets, and real clicks at 1440x900 and 390x844. Every wait is
// the production one; only while the gateway is stopped does the proof move a stored wake time.
// Run: FARMSLOT_CDP_PORT=<port> node --import tsx apps/command-center/scripts/prove-chat-auto-resume.mjs live
// and again with `restarts`; each part has its own stack, so with other ports both run at once.
// WORKBENCH_PROOF_OUTPUT keeps screenshots and results.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { GatewayClient } from '../../../packages/cli/src/gateway-client.ts';

import {
  base,
  env,
  fixture,
  log,
  open,
  resize,
  runProof,
  startGateway,
  stopGateway,
  temporary,
  until,
  url,
} from './lib/sessions-proof-stack.mjs';

const EMAIL = 'ann.proof@example.test';
const MINUTE = 60_000;
const part = process.argv[2] ?? 'live';
assert.ok(['live', 'restarts'].includes(part), 'live or restarts');
const SIZES = [
  [1440, 900],
  [390, 844],
];

// No agent of this machine may be found or asked about its login, and nothing may ask the
// Keychain: a recording `security` stands first in every PATH of the stack.
const stubs = path.join(temporary, 'stubs');
const keychainCalls = path.join(temporary, 'keychain-calls');
const isolatedHome = path.join(temporary, 'login');
for (const dir of [stubs, isolatedHome]) mkdirSync(dir, { recursive: true });
writeFileSync(path.join(stubs, 'security'), `#!/bin/sh\necho "$@" >> ${keychainCalls}\nexit 44\n`);
chmodSync(path.join(stubs, 'security'), 0o755);
const PATH = [stubs, fixture.cwd, path.dirname(process.execPath), '/opt/homebrew/bin'];
const isolated = { HOME: isolatedHome, PATH: [...PATH, '/usr/bin:/bin:/usr/sbin:/sbin'].join(':') };
Object.assign(base, isolated);
Object.assign(env, isolated);

/** Scripts the account a chat, or this machine's account probe, talks to. */
const account = (cwd, extra) => {
  const resetsAt = Math.floor((extra.limitedUntil ?? Date.now() + 60 * MINUTE) / 1000);
  writeFileSync(path.join(cwd, 'quota.json'), JSON.stringify({ email: EMAIL, resetsAt, ...extra }));
};
const LIMITED = { blocked: true };
const FREE = {};
account(fixture.cwd, LIMITED);

const testid = (name) => `id(${JSON.stringify(name)})`;
const STATE = `return {banner:text(id('native-quota-banner')),
  buttons:all.filter(e=>e.tagName==='BUTTON'&&shown(e)&&/^native-quota-/.test(e.dataset?.testid??'')).map(text),
  toggle:id('cc-settings-quota-auto-resume')?.checked,
  page:all.filter(e=>!e.children.length&&!['STYLE','SCRIPT'].includes(e.tagName)).map(e=>e.textContent+' '+[...e.attributes].map(a=>a.value).join(' ')).join(' ')};`;

let client;
let stops = [];
async function connect(token) {
  client = await new GatewayClient({ url, credential: { token }, timeout: 60_000 }).connect();
  client.onEvent(({ event, payload }) => {
    if (event === 'native.session.quota.stopped') stops.push(payload);
  });
}
const call = (method, params) => client.call(method, params);

class Chat {
  constructor(name) {
    this.name = name;
    this.cwd = path.join(temporary, 'chats', name);
    mkdirSync(this.cwd, { recursive: true });
  }
  get target() {
    return { sessionId: this.id, executionNodeId: 'local' };
  }
  get inputs() {
    const file = path.join(this.cwd, 'inputs');
    return existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n') : [];
  }
  get wakes() {
    return this.inputs.filter((line) => line.startsWith('[watch:quota]'));
  }
  account(extra) {
    account(this.cwd, extra);
  }
  async create(extra) {
    this.account(extra);
    const params = { runner: 'codex', cwd: this.cwd, approvalMode: 'ask', name: this.name };
    const { session } = await until(
      () =>
        call('native.session.create', params).catch((error) => {
          // A busy machine can miss the host's start window; nothing was created, so ask again.
          if (/^NATIVE_(HOST|SOURCE)_UNAVAILABLE$/.test(error.code)) return null;
          throw error;
        }),
      `${this.name} starts`,
    );
    this.id = session.id;
    return this;
  }
  async read() {
    return call('native.session.read', { ...this.target, limit: 20 });
  }
  send(text, extra = {}) {
    return call('native.session.send', {
      ...this.target,
      commandId: randomUUID(),
      text,
      ...extra,
    });
  }
  /** Sends one message and waits for its turn to end that way. */
  async turn(text, outcome) {
    const { commandId } = await this.send(text);
    await until(async () => {
      const { commands, session } = await this.read();
      const command = commands.find((entry) => entry.commandId === commandId);
      return command?.outcome === outcome && session.state === 'idle';
    }, `${this.name}: ${text} ${outcome}`);
    return commandId;
  }
  list(extra = {}) {
    return call('native.session.watch.list', { ...this.target, includeInactive: true, ...extra });
  }
  async watch() {
    return (await this.list()).watches.filter(({ spec }) => spec.kind === 'quota').at(-1);
  }
  arm(failedCommandId) {
    return call('native.session.watch.create', {
      ...this.target,
      watch: { kind: 'quota', failedCommandId },
    });
  }
  async limited(extra = LIMITED) {
    await this.create(extra);
    this.failed = await this.turn('start the work', 'failed');
    return this;
  }
  ended(state, timeout) {
    return until(
      async () => {
        const watch = await this.watch();
        return watch?.state === state && watch;
      },
      `${this.name} watch ${state}`,
      timeout,
    );
  }
}
const chat = (name) => new Chat(name);
const route = ({ id }) => `#native?sessionId=${id}&executionNodeId=local`;

/** Edits stored watches while no gateway runs, then boots a new one over them. */
async function restart(token, edit = () => {}) {
  client.close();
  await stopGateway();
  const file = path.join(env.FARMSLOT_HOME, 'state', 'native-session-watches.json');
  const stored = JSON.parse(readFileSync(file, 'utf8'));
  for (const watch of stored.watches) edit(watch);
  writeFileSync(file, JSON.stringify(stored));
  await startGateway();
  await connect(token);
}
const dueNow = (watch) => (watch.nextFireAt = new Date().toISOString());

async function defaultOff(ctx, off) {
  const { page, drive } = ctx;
  await delay(3_000);
  assert.deepEqual((await off.list()).watches, [], 'nothing is armed while the setting is off');
  for (const [width, height] of SIZES) {
    const size = `${width}x${height}`;
    await resize(page, width, height, width < 720);
    await open(ctx, '#config/settings?setting=chat.quota.autoResume');
    const settings = await drive.reach((s) => s.toggle !== undefined, 'the setting');
    assert.equal(settings.toggle, false, 'off by default');
    // The page scrolls to the linked row by itself first; a phone's sidebar covers the top half.
    await delay(500);
    await drive.read(`${testid('cc-settings-quota-auto-resume')}.scrollIntoView({block:'end'})`);
    await drive.shot(`auto-resume-setting-off-${size}`);
    await open(ctx, route(off));
    const shown = await drive.reach((s) => s.banner.includes('Usage limit reached'), 'the banner');
    assert.deepEqual(shown.buttons, ['Resume at reset', 'Switch account', 'Dismiss']);
    assert.ok(!shown.page.includes('ann.proof'), 'no email on the page');
    await drive.shot(`rate-limited-banner-${size}`);
  }
  log('setting is off by default, banner shown', 'nothing armed');
}

/** Armed by a click; one wake after the reset and its jitter. */
async function cleanWake(ctx, clean) {
  const { page, drive } = ctx;
  await resize(page, 1440, 900, false);
  await open(ctx, route(clean));
  await drive.click(testid('native-quota-resume'));
  const waiting = await drive.reach((s) => /Resumes at/.test(s.banner), 'the wait');
  assert.deepEqual(waiting.buttons, ['Cancel auto-resume', 'Switch account', 'Dismiss']);
  await drive.shot('auto-resume-armed-1440x900');
  await resize(page, 390, 844, true);
  await drive.shot('auto-resume-armed-390x844');
  const { spec, nextFireAt } = await clean.watch();
  assert.match(spec.accountRef, /^acct_[a-f0-9]{24}$/);
  const jitter = Date.parse(nextFireAt) - Date.parse(spec.resetsAt);
  assert.ok(jitter >= 0 && jitter <= MINUTE, `jitter ${jitter}`);
  await clean.ended('fired', 2 * MINUTE);
  assert.ok(Date.now() >= Date.parse(nextFireAt));
  assert.equal(clean.wakes.length, 1);
  await drive.reach((s) => !s.banner, 'the banner goes once the turn completed');
  log('one clean wake', `${jitter} ms after the reset`);
  return { jitterMs: jitter, wakes: clean.wakes };
}

/** A reply sent in the instant of the wake, and the host's refusal of a late wake. */
async function racing(chats) {
  const results = await Promise.all(
    chats.map(async (racer, index) => {
      await racer.arm(racer.failed);
      const { nextFireAt } = await racer.watch();
      await delay(Math.max(0, Date.parse(nextFireAt) - Date.now()) + index * 10 - 10);
      await racer.send('manual reply');
      await until(() => racer.inputs.includes('manual reply'), 'the reply');
      await until(async () => (await racer.watch()).state !== 'active', 'the race settles');
      await delay(1_500);
      const order = racer.inputs
        .slice(1)
        .map((line) => (line === 'manual reply' ? 'reply' : 'wake'));
      // Whichever came first, no wake ever follows the reply.
      assert.ok(order.lastIndexOf('wake') < order.indexOf('reply'), order.join());
      return order.join(',');
    }),
  );
  assert.ok(results.includes('reply'), `a reply beat its wake: ${results}`);
  const [racer] = chats;
  await until(async () => (await racer.read()).session.state === 'idle', 'idle');
  const last = (await racer.read()).commands.at(-1).commandId;
  const [reply, wake] = await Promise.allSettled([
    racer.send('second reply'),
    racer.send('late wake', { expectedLastCommandId: last }),
  ]);
  assert.equal(reply.status, 'fulfilled');
  assert.equal(wake.reason?.code, 'NATIVE_SESSION_COMMAND_SUPERSEDED');
  assert.ok(!racer.inputs.includes('late wake'));
  log('manual reply wins the race', results.join(' | '));
  return results;
}

/** The provider resets long before the time it announced; a real account sample shows it. */
async function earlyWake(early) {
  const sample = () =>
    call('providerAccounts.snapshot', { machines: [hostname()], forceRefresh: true });
  const windows = ({ machines }) =>
    machines[0].runners.find(({ runner }) => runner === 'codex')?.usage?.windows;
  assert.equal(windows(await sample())?.[0]?.remainingPercent, 0);
  await early.arm(early.failed);
  const before = await early.watch();
  assert.ok(Date.parse(before.nextFireAt) - Date.now() > 50 * MINUTE);
  early.account(FREE);
  account(fixture.cwd, FREE);
  assert.equal(windows(await sample())?.[0]?.remainingPercent, 80);
  await early.ended('fired', 2 * MINUTE);
  assert.equal(early.wakes.length, 1);
  assert.ok(Date.now() < Date.parse(before.spec.resetsAt) - 50 * MINUTE);
  log('early wake', 'a fresh account sample showed recovery');
}

/** Restart recovery, a reset over a day old, and three refused retries over four restarts. */
async function acrossRestarts(token, { durable, overdue, stuck }) {
  for (const entry of [durable, overdue, stuck]) await entry.arm(entry.failed);
  const attempts = [];
  for (const [index, minutes] of [2, 5, 15].entries()) {
    durable.account(FREE);
    overdue.account(FREE);
    // Allowed until the wake's turn, which meets the limit again under a new reset.
    stuck.account({ trap: true, resetsAt: Math.floor(Date.now() / 1000) + (index + 2) * 3600 });
    await restart(token, (watch) => {
      if (watch.sessionId === stuck.id && watch.state === 'active') dueNow(watch);
      if (index) return;
      if (watch.sessionId === durable.id) dueNow(watch);
      if (watch.sessionId === overdue.id) {
        watch.spec.resetsAt = new Date(Date.now() - 25 * 60 * MINUTE).toISOString();
        dueNow(watch);
      }
    });
    const watch = await until(
      async () => {
        const current = await stuck.watch();
        return current.spec.attempt === index + 1 && current;
      },
      `retry ${index + 1}`,
    );
    const wait = Date.parse(watch.nextFireAt) - Date.parse(watch.updatedAt);
    assert.equal(wait, minutes * MINUTE);
    assert.equal(stuck.wakes.length, index + 1);
    attempts.push(wait / MINUTE);
    if (index) continue;
    await durable.ended('fired');
    const { lastReason } = await overdue.ended('expired');
    assert.match(lastReason, /more than 24 hours ago/);
  }
  assert.equal(durable.wakes.length, 1, 'three restarts, still one wake');
  assert.equal(overdue.wakes.length, 0);
  log('restart recovery and overdue refusal', 'one wake, none');
  stops = [];
  stuck.account({ trap: true });
  await restart(token, (watch) => {
    if (watch.sessionId === stuck.id && watch.state === 'active') dueNow(watch);
  });
  await stuck.ended('expired');
  await until(() => stops.length, 'the owner is told', 5_000);
  assert.deepEqual(
    stops.map(({ sessionId }) => sessionId),
    [stuck.id],
    'the owner is told once',
  );
  assert.equal(stuck.wakes.length, 4);
  log('stopped after retries', attempts.join(', '));
  return attempts;
}

async function stoppedBanner(ctx, stuck) {
  const { page, drive } = ctx;
  const { quotaStop } = await stuck.list({ includeQuota: true });
  assert.equal(quotaStop.retriesExhausted, true);
  // A new provider reset refills nothing.
  stuck.account({ ...LIMITED, resetsAt: Math.floor(Date.now() / 1000) + 9 * 3600 });
  await assert.rejects(stuck.arm(quotaStop.failedCommandId), /used its 3 retries/);
  for (const [width, height] of SIZES) {
    await resize(page, width, height, width < 720);
    await open(ctx, route(stuck));
    const shown = await drive.reach((s) => /Auto-resume stopped/.test(s.banner), 'the stop');
    assert.deepEqual(shown.buttons, ['Switch account', 'Dismiss']);
    await drive.shot(`auto-resume-stopped-${width}x${height}`);
  }
  // Only a completed turn does.
  stuck.account(FREE);
  await stuck.turn('continue by hand', 'completed');
  stuck.account(LIMITED);
  const { watch } = await stuck.arm(await stuck.turn('and again', 'failed'));
  assert.equal(watch.spec.attempt, 0);
  log('budget', 'refilled by a completed turn only');
}

async function switchCancels(ctx, switched) {
  const { page, drive } = ctx;
  await call('native.profile.add', {
    executionNodeId: 'local',
    profileId: 'second',
    runner: 'codex',
  });
  await switched.arm(switched.failed);
  await resize(page, 1440, 900, false);
  await open(ctx, route(switched));
  await drive.click(testid('native-quota-switch'));
  // The header offers the same control; this one stands in the banner.
  const inBanner = (name) =>
    `ids(${JSON.stringify(name)}).find(e=>e.getRootNode().host?.closest('[data-testid=native-quota-switch-panel]'))`;
  await drive.click(
    `${inBanner('session-profile-switch-select')}?.shadowRoot.querySelector('.trigger')`,
  );
  await drive.click(
    `all.find(e=>shown(e)&&e.getAttribute('role')==='option'&&text(e).startsWith('second'))`,
  );
  await drive.shot('switch-account-1440x900');
  await drive.click(inBanner('session-profile-switch-btn'));
  // The switch stops the runner, and the chat's watches go with it.
  await until(
    async () => (await switched.read()).session.profileId === 'second' && !(await switched.watch()),
    'the switch ends the watch',
  );
  await drive.reach((s) => !s.banner, 'the banner goes with the old account');
  switched.account(FREE);
  await drive.type(testid('native-message'), 'continue on the other account');
  await drive.click(testid('native-send'));
  await until(() => switched.inputs.includes('continue on the other account'), 'the next turn');
  assert.equal(switched.wakes.length, 0);
  log('switching the account cancels the watch');
}

async function automatic(ctx) {
  const { page, drive } = ctx;
  await resize(page, 1440, 900, false);
  await open(ctx, '#config/settings?setting=chat.quota.autoResume');
  await drive.click(testid('cc-settings-quota-auto-resume'));
  await drive.reach((s) => s.toggle === true, 'the setting is on');
  const armed = await chat('auto').limited();
  const watch = await armed.ended('active');
  assert.equal(watch.spec.failedCommandId, armed.failed);
  await call('native.session.watch.cancel', { watchId: watch.id });
  await delay(3_000);
  assert.equal((await armed.watch()).state, 'cancelled', 'a cancelled stop is not armed again');
  log('the setting arms a new stop', 'once');
}

const limitedChats = (names) => Promise.all(names.map((name) => chat(name).limited()));
const PARTS = {
  async live(ctx) {
    const [off, early] = await limitedChats(['off', 'early']);
    await defaultOff(ctx, off);
    const soon = () => ({ limitedUntil: Date.now() + 15_000 });
    const clean = await chat('clean').limited(soon());
    const racers = await Promise.all([0, 1, 2, 3].map((n) => chat(`race-${n}`).limited(soon())));
    const [wake, races] = await Promise.all([
      cleanWake(ctx, clean),
      racing(racers),
      earlyWake(early),
    ]);
    await automatic(ctx);
    return { clean: wake, races };
  },
  async restarts(ctx) {
    const [durable, overdue, stuck, switched] = await limitedChats([
      'durable',
      'overdue',
      'stuck',
      'switched',
    ]);
    await switchCancels(ctx, switched);
    const retryMinutes = await acrossRestarts(ctx.token, { durable, overdue, stuck });
    await stoppedBanner(ctx, stuck);
    return { retryMinutes };
  },
};

async function prove(ctx) {
  await connect(ctx.token);
  const result = await PARTS[part](ctx);
  assert.equal(existsSync(keychainCalls), false, 'nothing asked the Keychain');
  client.close();
  return { part, ...result, keychainCalls: 0 };
}

await runProof('apps/command-center/scripts/chat-auto-resume-proof-seed.mts', STATE, prove);
