/**
 * Runs Active count proof (MANUAL-000281): three running trials and the three failed prepares they
 * retried, in one family of the real run store behind an in-process gateway. At 1280x860 and
 * 375x812 the sidebar badge, the activity bar and the `Active (N)` tab equal the cards shown, and
 * the toggle for the hidden failures is inside the viewport and opens them. Manage mode shows and
 * counts all six. `Showing X of Y runs` always equals the cards on screen.
 * Isolated: temp home, runs and ports; the run engine never starts.
 * Needs a headless CDP browser on FARMSLOT_CDP_PORT:
 *   FARMSLOT_CDP_PORT=9431 TSX_TSCONFIG_PATH=services/gateway/tsconfig.json node --import tsx \
 *     scripts/runner-validation/gateway/runs-active-count.mts --out <dir>
 */
import assert from 'node:assert/strict';
import type { ChildProcess } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import type { Run } from '@farmslot/protocol';

import { testGatewayIdentity } from '../../lib/test-gateway-identity-source.mts';
import { startProofBrowser, watchPageErrors } from '../lib/command-center-proof-browser.mts';
import { cleanupOnExit, startReaper, writeJson } from '../lib/isolated-stack.mts';

const { values } = parseArgs({
  options: { out: { type: 'string', default: path.join(tmpdir(), 'runs-active-count') } },
});
const repo = fileURLToPath(new URL('../../../', import.meta.url));
const output = path.resolve(values.out);
mkdirSync(output, { recursive: true });
const root = await mkdtemp(path.join(tmpdir(), 'runs-active-count-'));
const home = path.join(root, 'home');
const project = 'trial-proof';
Object.assign(process.env, {
  NODE_TEST_CONTEXT: '1',
  FARMSLOT_DISABLE_RUN_ENGINE_START: '1',
  FARMSLOT_HOME: home,
  FARMSLOT_RUNS_DIR: path.join(root, 'runs'),
  FARMSLOT_PROJECTS_DIR: path.join(root, 'projects'),
  FARMSLOT_POOL_DIR: path.join(root, 'pool'),
  FARMSLOT_TEST_STATUS_FILE: path.join(root, 'status.json'),
});
await writeJson(path.join(root, `projects/${project}/project.json`), {
  name: project,
  default_branch: 'main',
  task_dir: 'tasks',
});
await writeJson(path.join(root, 'pool/proof.json'), {
  machine: 'trial-proof',
  host: 'localhost',
  project,
  platform: 'cli',
  slots: [],
});
await writeJson(process.env.FARMSLOT_TEST_STATUS_FILE!, { slots: [] });

const reaper = startReaper();
reaper.path(root);
const children: ChildProcess[] = [];
const server = createServer();
let pageErrors: { close(): void } | undefined;
const cleanup = cleanupOnExit(async () => {
  pageErrors?.close();
  for (const child of children) child.kill('SIGTERM');
  server.closeAllConnections();
  server.close();
  await rm(root, { recursive: true, force: true });
  reaper.done();
});

interface Seen {
  width: number;
  overflow: number;
  badge: string;
  bar: string;
  showing: string;
  tab: string;
  cards: number;
  toggle: { left: number; right: number; text: string; reachable: boolean } | null;
}
// The table is measured unscrolled sideways, as it opens: the toggle must not need a swipe.
const SEEN = `const d=document.documentElement;const one=s=>all.find(e=>e.matches(s));
  const t=one('[data-testid=runs-superseded-prepare-toggle]');t?.scrollIntoView({block:'center'});
  const table=one('run-list')?.shadowRoot.querySelector('.work-inventory-scroll');
  if(table)table.scrollLeft=0;
  const r=t?.getBoundingClientRect();
  const hit=r&&t.getRootNode().elementFromPoint((r.left+r.right)/2,(r.top+r.bottom)/2);
  return {width:innerWidth,overflow:Math.max(d.scrollWidth,document.body.scrollWidth)-innerWidth,
    badge:one('[data-sidebar-section=runs]')?.querySelector('.fa-badge-count')?.textContent.trim(),
    bar:(one('fleet-summary-bar')?.shadowRoot.textContent.match(/Runs\\s*(\\d+)\\s*active/)??[])[1],
    showing:one('.result-count')?.textContent.trim(),
    tab:one('[data-testid=runs-view-active]')?.textContent.trim(),
    cards:all.filter(e=>e.matches('.run-card')&&e.getBoundingClientRect().height>0).length,
    toggle:r?{left:r.left,right:r.right,text:t.textContent.trim(),reachable:hit===t}:null};`;

const results: Record<string, unknown> = {};
try {
  const { createRun, updateRun } = await import('../../../services/gateway/src/runs/store.js');
  const { createGatewayAuthRuntime } =
    await import('../../../services/gateway/src/security/auth.js');
  const { createWebSocketServer } = await import('../../../services/gateway/src/server.js');

  const started = Date.now() - 60 * 60_000;
  const trial = (index: number, retry: boolean, family?: string): Run => {
    const at = new Date(started + (index + (retry ? 10 : 0)) * 60_000).toISOString();
    const run = createRun({
      project,
      flowType: 'dev',
      mode: 'autonomous',
      ticketOrPr: 'TRIAL-benchmark-baseline-against-candidate',
    });
    return updateRun(run.id, {
      familyId: family ?? run.id,
      summary: `Trial ${index} ${retry ? 'r1b' : 'r1'}`,
      status: retry ? 'monitoring' : 'failed',
      createdAt: at,
      steps: run.steps.map((step) =>
        step.name === 'prepare'
          ? { ...step, status: retry ? 'done' : 'failed', startedAt: at, completedAt: at }
          : step,
      ),
    });
  };
  const first = trial(1, false);
  for (const index of [2, 3]) trial(index, false, first.familyId);
  for (const index of [1, 2, 3]) trial(index, true, first.familyId);

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const gatewayUrl = `ws://127.0.0.1:${address.port}/ws`;
  process.env.GATEWAY_PORT = String(address.port);
  const secret = testGatewayIdentity(home, gatewayUrl);
  createWebSocketServer(server, createGatewayAuthRuntime({ FARMSLOT_HOME: home }));

  const { cdp, waitFor, shot, dismissNews, uiUrl } = await startProofBrowser({
    repo,
    root,
    output,
    gatewayUrl,
    secret,
    route: 'runs',
    children,
  });
  // A cold Vite server can outlast the helper's own wait; the next wait fails if the page never loads.
  await cdp('goto', 'runs', '--new').catch((error: unknown) => console.warn(String(error)));
  await waitFor<boolean>(
    "return !!document.querySelector('.auth-card,#connection-form,.onboarding-connect,farm-app');",
    Boolean,
    'app shell',
  );
  await cdp('login', 'runs');
  const page = await watchPageErrors(uiUrl);
  pageErrors = page;
  // The signed-in page reloads under watch: every error it logs from here fails the proof.
  page.reload();

  const shows = async (name: string, width: number, cards: number, tab: string) => {
    const settled = () =>
      waitFor<Seen>(
        SEEN,
        (value) => {
          results[`${name}${width}`] = value;
          return value.width === width && value.cards === cards && value.tab === tab;
        },
        `${name} at ${width}`,
      );
    await settled();
    // The What's-new card opens once, after the first rows.
    await dismissNews();
    const seen = await settled();
    await shot(`${name}-${width}`);
    assert.ok(seen.overflow <= 0, `no horizontal overflow at ${width}`);
    assert.equal(seen.badge, '3', 'the sidebar badge counts the running trials');
    assert.equal(seen.showing, `Showing ${cards} of ${cards} runs`);
    assert.equal(seen.bar, '3', 'the activity bar counts the running trials');
    return seen;
  };
  const toggleInside = ({ toggle, width }: Seen, text: string) => {
    assert.equal(toggle?.text, text);
    assert.ok(toggle.left >= 0 && toggle.right <= width, `toggle inside ${width}`);
    assert.ok(toggle.reachable, 'nothing covers or clips the toggle');
  };
  const toggle = () => cdp('click', 'runs', '[data-testid=runs-superseded-prepare-toggle]');
  const manage = () => cdp('click', 'runs', 'run-list >>> .manage-btn');

  for (const [width, height] of [
    [1280, 860],
    [375, 812],
  ] as const) {
    page.resize(width, height);
    toggleInside(await shows('collapsed', width, 3, 'Active (3)'), '3 superseded prepare failures');
    await toggle();
    toggleInside(
      await shows('expanded', width, 6, 'Active (3)'),
      'Hide 3 superseded prepare failures',
    );
    await toggle();
    await manage();
    assert.equal((await shows('managed', width, 6, 'Active (6)')).toggle, null);
    await manage();
  }
  results.pageErrors = page.errors;
  assert.deepEqual(page.errors, [], 'no console errors or page exceptions');
  results.pass = true;
} catch (error) {
  results.pass = false;
  results.error = error instanceof Error ? error.stack : String(error);
  process.exitCode = 1;
} finally {
  await writeFile(path.join(output, 'result.json'), `${JSON.stringify(results, null, 2)}\n`);
  await cleanup();
  console.log(JSON.stringify({ pass: results.pass, output }, null, 2));
  process.exit();
}
