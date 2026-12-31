#!/usr/bin/env tsx
// Import, update and export a Git pack through a real gateway and Command Center in headless
// Chrome, against packs on a local HTTPS server (ADR-089). No network, no model calls.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { startReviewInterfaceServers } from './e2e-static-review-interface.mts';
import {
  checkout,
  type Json,
  readJson,
  startImportFixture,
  stepLog,
  writeJson,
} from './lib/project-import-fixture.mts';
import { openProofPage, type ProofPage } from './lib/proof-page.mts';
import { testGatewayIdentity } from './lib/test-gateway-identity-source.mts';
import { freePort } from './runner-validation/lib/isolated-stack.mts';

const PROJECT = 'example-app-farm';
const VIEWPORTS = [
  [1440, 900],
  [390, 844],
] as const;
const step = stepLog();
const evidence = path.resolve(process.argv[2] ?? path.join(checkout, 'temp/project-import-ui'));
mkdirSync(evidence, { recursive: true });

const fixture = await startImportFixture('project-import-ui', (manifest) => {
  Object.assign(manifest.hooks as Json, { auto_update: 'bash hooks/auto-update.sh' });
});
const { root, farmslotDir, project, server, pack, url } = fixture;
let servers: ReturnType<typeof startReviewInterfaceServers> | undefined;
let page: ProofPage | undefined;

/** Everything but what points at the operator's own farm or carries a credential. */
function isolatedEnv(extra: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const kept = Object.entries(process.env).filter(
    ([key]) => !/^(FARMSLOT_|GATEWAY_|TSX_|VITE_)|_TOKEN$|_API_KEY$/.test(key),
  );
  return { ...Object.fromEntries(kept), ...extra };
}

async function signIn(view: ProofPage, token: string): Promise<void> {
  await view.until('sign-in form', () =>
    view.evaluate(`return Boolean(document.querySelector('.auth-secret'));`),
  );
  await view.evaluate(
    `const field=document.querySelector('.auth-secret');field.value=${JSON.stringify(token)};field.dispatchEvent(new Event('input',{bubbles:true}));document.querySelector('.auth-card').requestSubmit();`,
  );
  await view.until('release notes', () =>
    view.evaluate(
      `const button=walk('button.primary',document.querySelector('farm-app')?.shadowRoot?.querySelector('whats-new-modal')?.shadowRoot??document.querySelector('whats-new-modal')?.shadowRoot??new DocumentFragment());button?.click();return Boolean(button);`,
    ),
  );
}

/** Both sizes, without a clipped element or an error on the page. */
async function capture(view: ProofPage, name: string, tag: string): Promise<void> {
  for (const [width, height] of VIEWPORTS) {
    await view.resize(width, height);
    await delay(150);
    await view.shot(`${name}-${width}x${height}`);
    assert.deepEqual(await view.clipped(tag), [], `${name} at ${width}`);
  }
  await view.resize(...VIEWPORTS[0]);
  assert.deepEqual(view.errors, [], `${name}: console or page errors`);
}

try {
  const [gatewayPort, uiPort, cdpPort] = [await freePort(), await freePort(), await freePort()];
  const token = testGatewayIdentity(path.join(root, 'home'), `ws://127.0.0.1:${gatewayPort}`);
  mkdirSync(path.join(root, 'bin'));
  mkdirSync(path.join(root, 'user'));
  // No runner or GitHub client may do real work from here.
  for (const name of ['gh', 'claude', 'codex', 'cursor-agent', 'agent'])
    writeFileSync(path.join(root, 'bin', name), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
  servers = startReviewInterfaceServers({
    root: checkout,
    evidence,
    environment: isolatedEnv({
      ...fixture.env,
      PATH: `${path.join(root, 'bin')}:${process.env.PATH}`,
      HOME: path.join(root, 'user'),
      FARMSLOT_ROOT: farmslotDir,
      FARMSLOT_RUNS_DIR: path.join(root, 'runs'),
      FARMSLOT_DISPATCH_QUEUE_FILE: path.join(root, 'queue.json'),
      FARMSLOT_BACKLOG_FILE: path.join(root, 'backlog.json'),
      FARMSLOT_WORK_GRAPH_DIR: path.join(root, 'graphs'),
      GATEWAY_HOST: '127.0.0.1',
      GATEWAY_PORT: String(gatewayPort),
      VITE_PORT: String(uiPort),
      FARMSLOT_GATEWAY_PROFILE: 'proof',
      FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID: 'test-automation',
      FARMSLOT_DISABLE_ORCHESTRATION: '1',
      FARMSLOT_DISABLE_RUN_ENGINE_START: '1',
    }),
  });
  const uiUrl = `http://127.0.0.1:${uiPort}`;
  for (const deadline = Date.now() + 60_000; ; await delay(200)) {
    const ready = await Promise.all(
      [uiUrl, `http://127.0.0.1:${gatewayPort}/health`].map((address) =>
        // Refused until each server listens.
        fetch(address).then(
          () => true,
          () => false,
        ),
      ),
    );
    if (ready.every(Boolean)) break;
    const exited = [servers.gateway, servers.ui].some(({ exitCode }) => exitCode !== null);
    assert(!exited && Date.now() < deadline, `servers did not start; see ${evidence}`);
  }
  page = await openProofPage({ checkout, root, evidence, cdpPort, url: `${uiUrl}/#fleet` });
  const view = page;
  const { click, text, until, goto, evaluate } = view;
  const operation = () => evaluate<string>(`return find('import-operation')?.dataset.state;`);
  const reached = async (state: string) => {
    const ended = ['planned', 'done', 'partial', 'failed'];
    // The state it left stays on screen until the gateway answers.
    const before = await operation();
    await until(
      `operation ${state}`,
      async () => {
        const now = await operation();
        assert(now === state || now === before || !ended.includes(now), `${now}, not ${state}`);
        return now === state;
      },
      90_000,
    );
  };
  const shows = (testId: string, pattern: RegExp, timeoutMs?: number) =>
    until(`${testId} ${pattern}`, async () => pattern.test((await text(testId)) ?? ''), timeoutMs);
  await view.resize(...VIEWPORTS[0]);
  await signIn(view, token);
  step('signed in');

  // Everything about an empty farm leads to the import form.
  for (const route of ['home', 'runs', 'fleet']) {
    await goto(`#${route}`);
    await shows('farm-import-card', /no projects yet/);
  }
  await shows('fleet-empty', /No slots configured/);
  await capture(view, 'fleet-empty', 'fleet-canvas');
  step('an empty farm offers an import on Home, Runs and Fleet');

  // A link fills the form in. Nothing is asked of the repository until Review.
  await goto(`#import?pack=${encodeURIComponent('https://u:hunter2@example.invalid/a/b.git')}`);
  await shows('import-link-refused', /form is empty/);
  assert.doesNotMatch(await evaluate<string>('return location.href+document.title;'), /hunter2/);
  await goto(`#import?pack=${encodeURIComponent(url)}`);
  await until(
    'prefilled form',
    async () => (await evaluate(`return find('import-url')?.value;`)) === url,
  );
  await delay(1_000);
  assert.deepEqual(server.requests(), [], 'a link must not contact the repository');
  await capture(view, 'import-form', 'project-import-panel');
  step('a link prefills the form and makes no Git request');

  await click('import-review');
  await reached('planned');
  assert(server.requests().length > 0);
  assert.match((await text('plan-scripts')) ?? '', /hooks\/smoke\.sh/);
  assert.equal(existsSync(project), false, 'a review installs nothing');
  const enabled = () => evaluate<boolean>(`return !find('import-apply').disabled;`);
  assert.equal(await enabled(), false, 'the scripts are not accepted yet');
  const ticked = (testId: string) =>
    evaluate<boolean>(`return find(${JSON.stringify(testId)}).checked;`);
  assert.deepEqual(
    [await ticked('plan-auto-check'), await ticked('plan-allow-hook')],
    [true, false],
  );
  await capture(view, 'import-review', 'project-import-panel');
  // The plan is the gateway's, so a reload changes nothing.
  await view.reload();
  await reached('planned');
  step('review shows projects and scripts, survives a reload, installs nothing');

  await click('plan-accept');
  await until('Import enabled', enabled);
  await evaluate(
    `window.__seen=[];const look=()=>{const o=find('import-operation');if(o?.dataset.state==='applying')window.__seen.push(find('operation-steps')?.children.length??0);requestAnimationFrame(look);};look();`,
  );
  await click('import-apply');
  await reached('done');
  const seen = await evaluate<number[]>('return [...new Set(window.__seen)];');
  assert(seen.length > 2, `steps must arrive one by one, saw counts ${seen.join()}`);
  assert.match((await text('operation-result')) ?? '', /is installed/);
  await capture(view, 'import-done', 'project-import-panel');
  const state = () =>
    readJson(path.join(fixture.workspace, 'state.json')) as {
      packs: Record<string, { preferences?: Json; origin?: Json }>;
    };
  const installed = () => state().packs['example-app'];
  assert.deepEqual(installed().preferences, { autoCheckUpdates: true, allowAutoUpdateHook: false });
  await goto('#fleet');
  await until('import card gone', async () => (await text('farm-import-card')) === null);
  step(`imported with live steps (${seen.join(', ')})`);

  // The operator's own settings, and a local edit of a file the pack also changes.
  const poolDir = path.join(farmslotDir, 'pool');
  const poolFile = path.join(poolDir, readdirSync(poolDir).find((name) => name.endsWith('.json'))!);
  const pool = readJson(poolFile) as { slots: Json[] };
  pool.slots[0].vars = { port: 4321 };
  writeJson(poolFile, pool);
  const poolBefore = readFileSync(poolFile, 'utf-8');
  const projectJson = path.join(project, 'project.json');
  writeJson(projectJson, { ...readJson(projectJson), auto_recovery: { enabled: true } });
  const template = 'fixtures/app.env.template';
  writeFileSync(path.join(project, template), 'EDITED=here\n');
  writeFileSync(path.join(pack.src, 'projects', PROJECT, template), 'EDITED=upstream\n');
  const second = pack.push('edit the template');

  await goto(`#config/project/${PROJECT}`);
  await shows('farm-installed-version', new RegExp(fixture.first.slice(0, 10)));
  const before = server.requests().length;
  await click('farm-check-now');
  await shows('farm-update-available', /Update available/, 60_000);
  const asked = server.requests().slice(before);
  // Listing refs takes one discovery and one ls-refs request; a fetch would add another POST.
  assert(asked.filter((line) => line.startsWith('POST')).length <= 1, asked.join('\n'));
  assert.equal(installed().origin?.installedSha, fixture.first);
  await capture(view, 'settings-update', 'farm-source-settings');
  for (const route of ['runs', 'fleet']) {
    await goto(`#${route}`);
    await shows('farm-update-badge', /Farm update/);
  }
  await capture(view, 'fleet-badge', 'fleet-canvas');
  step('Check now finds the update without fetching it; Fleet and Runs show the badge');

  await goto(`#config/project/${PROJECT}`);
  await click('farm-review-update');
  await reached('planned');
  await shows('plan-conflicts', /app\.env\.template/);
  assert.equal(await evaluate(`return walk('.diff .removed').textContent;`), '-EDITED=here');
  await click('plan-accept');
  await delay(200);
  assert.equal(await enabled(), false, 'the conflict has no answer yet');
  await capture(view, 'update-conflict', 'project-import-panel');
  await click('plan-replace');
  await until('Update enabled', enabled);
  await click('import-apply');
  await reached('done');
  assert.equal(readFileSync(path.join(project, template), 'utf-8'), 'EDITED=upstream\n');
  assert.equal(readFileSync(poolFile, 'utf-8'), poolBefore, 'slot ports stay');
  assert.deepEqual(readJson(projectJson).auto_recovery, { enabled: true });
  const backups = path.join(farmslotDir, '.pack-sync-backups', PROJECT);
  assert(
    readdirSync(backups).some((stamp) => {
      const copy = path.join(backups, stamp, template);
      return existsSync(copy) && readFileSync(copy, 'utf-8') === 'EDITED=here\n';
    }),
  );
  assert.equal(installed().origin?.installedSha, second);
  step('a conflict waits for an answer, is backed up, and settings stay');

  await goto(`#config/project/${PROJECT}`);
  await shows('farm-up-to-date', /Up to date/);
  await click('farm-auto-check');
  await until(
    'automatic checks off',
    async () => installed().preferences?.autoCheckUpdates === false,
  );
  await click('farm-auto-update-hook');
  await until(
    'pack updater allowed',
    async () => installed().preferences?.allowAutoUpdateHook === true,
  );
  step('both switches are stored');

  const notes = path.join(project, 'NOTES.md');
  writeFileSync(notes, `AKIA${'QWERTYUIOPASDFGH'}\n`);
  await click('farm-export');
  await click('farm-export-build');
  await shows('farm-source-error', /NOTES\.md/, 60_000);
  assert.equal(await text('farm-export-result'), null);
  writeFileSync(notes, 'clean\n');
  await click('farm-export-build');
  await shows('farm-export-result', /NOTES\.md/, 60_000);
  await shows('farm-export-download', /Download example-app-farm\.tar\.gz/);
  await capture(view, 'settings-export', 'farm-source-settings');
  step('export stops on a planted key, then lists its files');

  await server.stop();
  await click('farm-check-now');
  await shows('farm-last-check', /the last attempt failed: .*could not be reached/, 60_000);
  assert.doesNotMatch((await text('farm-last-check')) ?? '', /^never/);
  await goto('#import');
  await view.type('import-url', url);
  await click('import-review');
  await reached('failed');
  assert.equal(await evaluate(`return find('import-error').dataset.code;`), 'SOURCE_OFFLINE');
  await capture(view, 'import-offline', 'project-import-panel');
  await click('import-start-over');
  await until(
    'the form keeps the source',
    async () => (await evaluate(`return find('import-url')?.value;`)) === url,
  );
  step('offline: the last answer and the form are kept');
  assert.deepEqual(view.errors, []);
  console.log(`project import UI canary passed: ${evidence}`);
} finally {
  await page?.close();
  await servers?.stop();
  await server.stop();
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
