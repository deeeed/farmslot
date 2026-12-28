// The Desktop app for a proof: real Electron on the built app, with its own profile, signed in to the
// proof's private gateway.
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import path from 'node:path';

import { CdpWebPage } from '../../../../packages/recipe-runner/src/runtime/cdp.ts';

import { targets } from './drop-proof-frame.mjs';
import { base, log, source, temporary, until, url } from './sessions-proof-stack.mjs';

const app = path.join(source, 'apps/command-center-desktop');

/** A debugging port nobody listens on, so the proof never drives another browser. */
const freePort = () =>
  new Promise((resolve, reject) => {
    const probe = createServer().once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });

async function signIn(port, token) {
  const settings = await until(
    () =>
      targets(port).then(
        (all) => all.find((entry) => entry.type === 'page' && entry.url.endsWith('/settings')),
        () => undefined, // Electron is not listening yet.
      ),
    'Desktop connection settings',
    60_000,
  );
  const page = await CdpWebPage.connectToTarget(settings);
  await until(
    () => page.evaluate("document.readyState==='complete'&&typeof farmslotDesktop==='object'"),
    'loaded settings',
  );
  const connection = JSON.stringify({ url, token, rememberMe: false });
  await page.evaluate(`farmslotDesktop.saveConnection(${connection})`);
  // Not awaited: the page that asked is gone before it could answer.
  await page.evaluate('void farmslotDesktop.openUi()');
  await until(
    () => page.evaluate("location.pathname==='/cc/'&&!!document.querySelector('.fa-main')"),
    'signed-in Desktop',
    60_000,
  );
  log('Desktop signed in');
  return page;
}

/** Runs `prove(page, port)` in the app, after `hook` has run in its main process. */
export async function desktopApp(token, hook, prove) {
  const port = await freePort();
  const preload = path.join(temporary, 'desktop-hook.cjs');
  writeFileSync(preload, hook);
  const binary =
    process.env.DESKTOP_PROOF_ELECTRON ?? createRequire(path.join(app, 'package.json'))('electron');
  const desktop = spawn(binary, ['-r', preload, app], {
    env: {
      ...base,
      FARMSLOT_DESKTOP_USER_DATA: path.join(temporary, 'desktop'),
      FARMSLOT_DESKTOP_CDP_PORT: String(port),
    },
    stdio: ['ignore', 'inherit', 'inherit'],
  });
  const exited = new Promise((resolve) => desktop.once('exit', resolve));
  let page;
  try {
    page = await signIn(port, token);
    return await prove(page, port);
  } finally {
    page?.session.close();
    desktop.kill('SIGTERM');
    const timer = setTimeout(() => desktop.kill('SIGKILL'), 10_000);
    await exited;
    clearTimeout(timer);
  }
}
