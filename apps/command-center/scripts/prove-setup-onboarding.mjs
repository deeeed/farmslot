// The first run of a farm without projects, on the built bundle: farm tabs behind "Set up Runs and
// Farms", the setup checklist with live doctor checks, the microphone test, the Companion QR code
// from the top bar and from Settings, and the farm tabs back as soon as a project is registered,
// without a reload. In a headless Chrome this script starts, then in the Desktop app.
// GitHub is signed out in a config directory of its own, and no real agent CLI can start.
// Run: yarn workspace @farmslot/command-center-ui build
//      yarn workspace @farmslot/command-center-desktop build
//      node --import tsx apps/command-center/scripts/prove-setup-onboarding.mjs
// WORKBENCH_PROOF_OUTPUT keeps screenshots and results. SETUP_PROOF_ONLY=browser|desktop runs one.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';

process.env.FARMSLOT_CDP_PORT ??= '9341';
const only = process.env.SETUP_PROOF_ONLY;
const { fakeMicrophone } = await import('./lib/voice-proof-microphone.mjs');
const { desktopApp } = await import('./lib/desktop-proof-app.mjs');
const { keyboard } = await import('./lib/proof-keyboard.mjs');
const {
  base,
  cdpPort,
  driver,
  env,
  fixture,
  log,
  open,
  resize,
  runProof,
  startGateway,
  stopGateway,
  temporary,
  tmux,
  ui,
  until,
} = await import('./lib/sessions-proof-stack.mjs');

const projects = path.join(temporary, 'projects');
mkdirSync(projects);
for (const each of [env, base]) {
  for (const name of ['GH_TOKEN', 'GITHUB_TOKEN']) delete each[name];
  each.GH_CONFIG_DIR = path.join(temporary, 'gh');
}
env.FARMSLOT_PROJECTS_DIR = projects;
/** An agent CLI that only answers its version and whether it is signed in, which `signedIn` says. */
const signedIn = path.join(temporary, 'signed-in');
const stub = (runner, body) =>
  writeFileSync(path.join(fixture.cwd, runner), `#!/bin/sh\n${body}\nexit 64\n`, { mode: 0o700 });
stub('pi', '');
stub(
  'claude',
  `case "$*" in
  *--version*) echo '2.1.200 (Claude Code)'; exit 0;;
  *"auth status"*) if [ -f '${signedIn}' ]; then echo '{"loggedIn":true,"authMethod":"claude.ai"}'; exit 0; fi
    echo '{"loggedIn":false}'; exit 1;;
esac`,
);

/** The gateway's speech service: answers any clip. */
const speech = createServer((request, response) => {
  const chunks = [];
  request.on('data', (chunk) => chunks.push(chunk));
  request.on('end', () => {
    speech.clips = (speech.clips ?? 0) + 1;
    // The app's own sample is a WAV file; what a browser records is not.
    speech.sample = Buffer.concat(chunks).includes('RIFF');
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({ text: 'One two.' }));
  });
});
await new Promise((resolve) => speech.listen(0, '127.0.0.1', resolve));
speech.unref();
Object.assign(env, {
  FARMSLOT_VOICE_STT_ENABLED: '1',
  FARMSLOT_VOICE_STT_URL: `http://127.0.0.1:${speech.address().port}`,
});

const profile = mkdtempSync(path.join(tmpdir(), 'setup-proof-'));
const { heardFile, hear } = fakeMicrophone(profile);
hear(0);
const AUDIO = {
  'use-fake-device-for-media-stream': '',
  'use-file-for-fake-audio-capture': heardFile,
  // Chrome's sandboxed audio process cannot read that file and would record silence.
  'disable-features': 'AudioServiceSandbox,AudioServiceOutOfProcess',
};

const STATE = `
  const step=n=>ids('setup-step').find(e=>e.dataset.step===n);
  const toggle=id('sidebar-farm-setup');
  const deep=r=>{const a=r.activeElement;return a?.shadowRoot?.activeElement?deep(a.shadowRoot):a;};
  const at=deep(document);
  return {
    focus:!at||at===document.body?'':at.closest('dialog')?'dialog':at.dataset.testid??at.tagName,
    nav:all.filter(e=>e.dataset?.sidebarSection&&shown(e)).map(e=>e.dataset.sidebarSection),
    farm:toggle?toggle.getAttribute('aria-expanded'):null,label:text(toggle),
    cut:all.filter(e=>/^Needs you: /.test(e.getAttribute?.('aria-label')??'')&&shown(e)
      &&e.getBoundingClientRect().right>e.parentElement.getBoundingClientRect().right+1).length,
    checklist:Boolean(id('setup-checklist')),progress:text(id('setup-progress')),
    steps:Object.fromEntries(ids('setup-step').map(e=>[e.dataset.step,e.dataset.state])),
    checks:Object.fromEntries(ids('setup-check').map(e=>[e.dataset.check,text(e)])),
    microphone:text(id('setup-microphone-result')),
    dialog:text(id('pairing-dialog')?.querySelector('h2')),
    qr:Boolean(id('pairing-dialog')?.querySelector('.pairing-qr')?.naturalWidth),
    address:(f=>f?f.value+(f.value&&named('LABEL','Include remote profile').control.checked?'*':''):'')(
      all.find(e=>e.id==='pairing-remote-gateway-url')),
    problem:text(id('pairing-dialog')?.querySelector('.pairing-error')),
  };`;
const CORE = ['home', 'decisions', 'terminal', 'prs', 'drops', 'config'];
const FARM = ['fleet', 'plan', 'runs', 'evals'];
const has = (nav, routes) => routes.every((route) => nav.includes(route));
const go = (page, hash) => page.evaluate(`void (location.hash=${JSON.stringify(hash)})`);
/**
 * Makes a QR code in the open dialog. This gateway listens on localhost only, so no address is
 * detected and one has to be typed. The page keeps it: shown again, it needs nothing but Generate.
 */
async function generate(drive) {
  if (!(await drive.state()).address) {
    await drive.click("named('LABEL','Include remote profile')");
    await drive.type("all.find(e=>e.id==='pairing-remote-gateway-url')", 'wss://farm.example.org');
  }
  await drive.reach((s) => s.address === 'wss://farm.example.org*', 'an address to pair with');
  await drive.click("id('pairing-generate')");
  await drive.reach((s) => s.qr, 'a QR code');
}

/** Shows the pairing dialog from `button`, and closes it with Escape. */
async function pair({ page, drive }, button, shot) {
  await drive.click(`id('${button}')`);
  await drive.reach(
    (s) => s.dialog === 'Pair Companion' && s.focus === 'dialog',
    `the dialog from ${button}`,
  );
  // Backwards past its first control and forwards past its last: never to the page behind.
  const keys = keyboard(page);
  for (const [times, modifiers] of [
    [3, 8],
    [30, 0],
  ])
    for (let press = 0; press < times; press += 1) {
      await keys.press('Tab', modifiers);
      assert.match((await drive.state()).focus, /^(dialog)?$/, 'focus stays in the dialog');
    }
  if (shot) {
    await generate(drive);
    await page.evaluate("document.querySelector('.pairing-qr').scrollIntoView({block:'center'})");
    await drive.shot(shot);
  }
  await keys.press('Escape');
  await drive.reach((s) => !s.dialog && s.focus === button, `Escape goes back to ${button}`);
}

/** Every check of an empty farm, on the page of `ctx`. */
async function proveEmpty(ctx, name) {
  const { page, drive } = ctx;
  const { reach, click, shot } = drive;
  const first = await reach(
    (s) => s.farm === 'false' && s.steps.runner === 'todo' && s.steps.github === 'todo',
    'an empty farm with its checks',
    60_000,
  );
  assert.match(first.label, /^Set up Runs and Farms/);
  assert.deepEqual([...first.nav].sort(), [...CORE].sort(), 'only the core tabs');
  assert.deepEqual(Object.keys(first.checks), [
    'runner:claude',
    'runner:codex',
    'runner:pi',
    'github',
    'voice',
    'companion',
  ]);
  assert.equal(first.cut, 0, 'the top bar still shows the whole Needs you count');
  log(`${name} checks`, JSON.stringify(first.checks));
  assert.match(first.checks['runner:claude'], /not signed in.*Sign in/);
  await shot(`${name}-1-empty-1440x900`);
  writeFileSync(signedIn, '');
  await click("id('setup-recheck')");
  await reach((s) => s.steps.runner === 'ready', 'a sign-in seen by Check again');
  rmSync(signedIn);

  await click("id('sidebar-farm-setup')");
  const opened = await reach((s) => s.farm === 'true' && has(s.nav, FARM), 'every tab');
  assert.ok(has(opened.nav, CORE));
  await shot(`${name}-2-all-tabs-1440x900`);
  await click("all.find(e=>e.dataset?.sidebarSection==='prs'&&shown(e))");
  await reach((s) => s.hash.startsWith('#prs') && s.farm === 'true', 'kept on another page');
  await click("id('sidebar-farm-setup')");
  await reach((s) => s.farm === 'false' && !has(s.nav, ['runs']), 'closed again');
  await go(page, '#home?panels=sidebar');
  await reach((s) => s.checklist, 'Home');

  hear(0);
  await click("id('setup-test-microphone')");
  await reach((s) => /nothing was heard/.test(s.microphone), 'a silent microphone');
  hear(0.5);
  const clips = speech.clips ?? 0;
  await click("id('setup-test-microphone')");
  const heard = await reach((s) => s.steps.microphone === 'ready', 'a working microphone');
  assert.match(heard.microphone, /speech-to-text answered/);
  assert.deepEqual([speech.clips, speech.sample], [clips + 1, false], 'it was given the clip');

  // On device: the voice stays here, and a model that is not downloaded is not called ready.
  await page.evaluate("localStorage.setItem('farmslot.cc.voiceEngine','local')");
  await click("id('setup-test-microphone')");
  await reach(
    (s) =>
      s.steps.microphone === 'todo' &&
      /works\..*not downloaded yet.*gateway's speech-to-text answered/.test(s.microphone),
    'on-device speech-to-text, not ready',
  );
  assert.deepEqual([speech.clips, speech.sample], [clips + 2, true], 'the gateway got the sample');
  await page.evaluate("localStorage.removeItem('farmslot.cc.voiceEngine')");

  await pair(ctx, 'pair-companion-button', `${name}-3-pairing-top-bar-1440x900`);
  await pair(ctx, 'setup-pair-companion');
  await go(page, '#config/settings?panels=sidebar');
  await pair(ctx, 'cc-settings-pair-companion', `${name}-4-pairing-settings-1440x900`);
  await go(page, '#home?panels=sidebar');
  await reach((s) => s.checklist, 'Home');
}

/** A project appears on the gateway: the farm tabs come back on the page as it is. */
async function proveUnlock({ page, drive }, name) {
  await page.evaluate("window.proofSamePage='yes'");
  const project = path.join(projects, 'first-app');
  mkdirSync(project);
  const since = Date.now();
  writeFileSync(
    path.join(project, 'project.json'),
    JSON.stringify({
      name: 'first-app',
      default_branch: 'main',
      repo_url: 'https://github.com/acme/first-app',
    }),
  );
  const unlocked = await drive.reach(
    (s) => s.farm === null && has(s.nav, FARM) && !s.checklist,
    'Runs and Fleet, unlocked',
  );
  const unlockMs = Date.now() - since;
  assert.equal(await page.evaluate('window.proofSamePage'), 'yes', 'without a reload');
  await drive.shot(`${name}-5-unlocked-1440x900`);
  rmSync(project, { recursive: true });
  await drive.reach((s) => s.farm === 'false' && s.checklist, 'an empty farm again');
  return { unlockMs, nav: unlocked.nav };
}

/** A phone redeems the QR code, and the checklist knows. */
async function proveRedeem({ page, drive, client }) {
  await drive.click("id('setup-pair-companion')");
  await drive.reach((s) => s.dialog, 'the dialog');
  await generate(drive);
  const code = await page.evaluate(
    "document.querySelector('farm-app').pairingPayload.profiles[0].code",
  );
  await keyboard(page).press('Escape');
  const before = await drive.reach((s) => !s.dialog, 'closed');
  assert.equal(before.steps.companion, 'todo', 'a code alone pairs nothing');
  const { profile } = await client.call('pairing.exchange', { code });
  assert.ok(profile.secret);
  await drive.click("id('setup-recheck')");
  await drive.reach((s) => s.steps.companion === 'ready', 'the paired phone');
}

/** The gateway comes back without its speech service: nothing it said before still stands. */
async function proveRestart({ page, drive }) {
  await open({ page }, '#home');
  await drive.click("id('setup-test-microphone')");
  await drive.reach((s) => s.steps.microphone === 'ready', 'a working microphone', 60_000);
  await stopGateway();
  env.FARMSLOT_VOICE_STT_ENABLED = '0';
  await startGateway();
  const after = await drive.reach(
    (s) => /not set up/.test(s.checks.voice ?? ''),
    'the checks of the restarted gateway',
    60_000,
  );
  assert.deepEqual([after.steps.microphone, after.microphone], ['todo', '']);
}

async function proveSignIn({ drive }) {
  await drive.click(
    "ids('setup-step').find(e=>e.dataset.step==='github').querySelector('[data-testid=setup-sign-in]')",
  );
  await drive.reach((s) => /^#(terminal|sessions)\?.*worker=/.test(s.hash), 'a terminal');
  await until(
    () =>
      tmux('list-panes', '-a', '-F', '#{pane_id}')
        .trim()
        .split('\n')
        .some((pane) =>
          tmux('capture-pane', '-p', '-t', pane).includes('gh auth login --hostname'),
        ),
    'the sign-in command in it',
  );
}

async function provePhone(ctx) {
  const { page, drive } = ctx;
  await resize(page, 390, 844, true);
  await open(ctx, '#home');
  await drive.reach((s) => s.steps.github === 'todo', 'Home on a phone', 60_000);
  await drive.shot('browser-6-empty-390x844');
  await pair(ctx, 'pair-companion-button', 'browser-7-pairing-390x844');
  await resize(page, 1440, 900, false);
}

/** With the request for the dialog dropped, the check for it must fail. */
async function proveBreak({ page, drive }) {
  await page.evaluate(`void (()=>{const send=window.dispatchEvent.bind(window);
    window.dispatchEvent=(event)=>event.type==='farmslot-pair-companion'||send(event);})()`);
  await drive.click("id('setup-pair-companion')");
  const shown = drive.reach((s) => s.dialog, 'the dialog', 1_500);
  await assert.rejects(shown, /Timed out: the dialog/);
}

const chrome = spawn(
  process.env.FARMSLOT_CHROME ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  [
    '--headless=new',
    `--remote-debugging-port=${cdpPort}`,
    `--user-data-dir=${profile}`,
    '--no-first-run',
    ...Object.entries(AUDIO).map(([flag, value]) => `--${flag}${value && `=${value}`}`),
    'about:blank',
  ],
  { stdio: 'ignore' },
);

async function proveBrowser(ctx) {
  const { page } = ctx;
  const { targetInfo } = await page.session.call('Target.getTargetInfo');
  await page.session.call('Browser.setPermission', {
    browserContextId: targetInfo.browserContextId,
    origin: ui,
    permission: { name: 'microphone' },
    setting: 'granted',
  });
  await resize(page, 1440, 900, false);
  await open(ctx, '#home?panels=sidebar');
  await proveEmpty(ctx, 'browser');
  const unlock = await proveUnlock(ctx, 'browser');
  await provePhone(ctx);
  await open(ctx, '#home');
  await proveBreak(ctx);
  await open(ctx, '#home');
  await ctx.drive.reach((s) => s.steps.github === 'todo', 'Home', 60_000);
  await proveRedeem(ctx);
  await proveSignIn(ctx);
  log('browser');
  return unlock;
}

// macOS refuses the microphone to this unpackaged app without asking. The fake one is no device of
// its, so the proof gives that answer; the app's own rules for who may record still run.
const HOOK = `const {app,systemPreferences}=require('electron');
systemPreferences.askForMediaAccess=async()=>true;
for(const [flag,value] of Object.entries(${JSON.stringify(AUDIO)}))app.commandLine.appendSwitch(flag,value);`;

async function proveDesktop(page) {
  const errors = [];
  page.session.on('Runtime.exceptionThrown', (event) =>
    errors.push(event.exceptionDetails?.exception?.description ?? event.exceptionDetails?.text),
  );
  page.session.on('Runtime.consoleAPICalled', (event) => {
    if (event.type === 'error')
      errors.push(event.args.map((arg) => arg.value ?? arg.description).join(' '));
  });
  await page.session.call('Runtime.enable');
  await resize(page, 1440, 900, false);
  const ctx = { page, drive: driver(page, STATE) };
  if (await ctx.drive.read("return Boolean(named('BUTTON','Got it'));"))
    await ctx.drive.click("named('BUTTON','Got it')");
  await go(page, '#home?panels=sidebar');
  await proveEmpty(ctx, 'desktop');
  const unlock = await proveUnlock(ctx, 'desktop');
  assert.deepEqual(errors, [], 'no console or page errors in Desktop');
  log('desktop');
  return { ...unlock, errors };
}

try {
  await until(
    () =>
      fetch(`http://127.0.0.1:${cdpPort}/json/version`).then(
        (r) => r.ok,
        () => false,
      ),
    'Chrome',
  );
  await runProof(
    'apps/command-center/scripts/sessions-workbench-proof-fixture.mts',
    STATE,
    async (ctx) => ({
      ...(only !== 'desktop' ? { browser: await proveBrowser(ctx) } : {}),
      ...(only !== 'browser' ? { desktop: await desktopApp(ctx.token, HOOK, proveDesktop) } : {}),
      ...(only !== 'desktop' ? { restarted: (await proveRestart(ctx)) ?? true } : {}),
    }),
    { built: true },
  );
} finally {
  const exited = new Promise((resolve) => chrome.once('exit', resolve));
  chrome.kill();
  await exited;
  rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
