/**
 * Command Center for a live proof: Vite from this checkout against an isolated gateway, signed
 * in through Agent Chrome over CDP, with probe helpers for one route. Evaluated probes may use
 * `all`, every element in the page including shadow roots.
 */
import assert from 'node:assert/strict';
import { type ChildProcess, execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

import { freePort } from './isolated-stack.mts';

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
export const walk =
  "const walk=r=>[...r.querySelectorAll('*')].flatMap(e=>e.shadowRoot?[e,...walk(e.shadowRoot)]:[e]);const all=walk(document);";

export async function startProofBrowser(options: {
  repo: string;
  root: string;
  output: string;
  gatewayUrl: string;
  secret: string;
  route: string;
  children: ChildProcess[];
  /** Another browser than the shared Agent Chrome. */
  cdpPort?: number;
}) {
  const { repo, root, output, gatewayUrl, secret, route, children } = options;
  // The browser signs in with the person credential, as a person does: the page exchanges it
  // for an expiring device session.
  await writeFile(
    path.join(root, 'home/gateways.json'),
    JSON.stringify({
      gateways: { proof: { url: gatewayUrl, authMode: 'token', secret } },
    }),
  );
  const uiPort = await freePort();
  const env = {
    ...process.env,
    FARMSLOT_GATEWAY: gatewayUrl,
    FARMSLOT_GATEWAY_PROFILE: 'proof',
    FARMSLOT_UI_URL: `http://127.0.0.1:${uiPort}`,
    FARMSLOT_CDP_PORT: String(options.cdpPort ?? process.env.FARMSLOT_CDP_PORT ?? '9323'),
  };
  const log = fs.openSync(path.join(output, 'vite.log'), 'w');
  const ui = spawn(
    process.execPath,
    [
      path.join(repo, 'node_modules/vite/bin/vite.js'),
      '--host',
      '127.0.0.1',
      '--port',
      String(uiPort),
      '--strictPort',
    ],
    {
      cwd: path.join(repo, 'apps/command-center/ui'),
      env: { ...env, VITE_FARMSLOT_GATEWAY_URL: gatewayUrl },
      stdio: ['ignore', log, log],
    },
  );
  children.push(ui);
  const uiDeadline = Date.now() + 120_000;
  for (;;) {
    try {
      if ((await fetch(env.FARMSLOT_UI_URL)).ok) break;
    } catch (error) {
      if (!(error instanceof TypeError)) throw error;
    }
    assert.equal(ui.exitCode, null, 'isolated UI exited');
    assert.ok(Date.now() < uiDeadline, 'isolated UI must start');
    await delay(300);
  }

  const cdpScript = path.join(repo, 'apps/command-center/scripts/cdp.mjs');
  // Asynchronous: the gateway runs in this process, and a synchronous child would stall it.
  const runFile = promisify(execFile);
  const cdp = async (...args: string[]): Promise<unknown> => {
    const text = (
      await runFile(process.execPath, [cdpScript, ...args], {
        cwd: repo,
        env,
        encoding: 'utf8',
        timeout: 60_000,
      })
    ).stdout.trim();
    if (!text) return null;
    try {
      return JSON.parse(text);
    } catch (error) {
      // The helper prints evaluated strings as plain text.
      if (!(error instanceof SyntaxError)) throw error;
      return text;
    }
  };
  const probe = (body: string) => cdp('eval', route, `${walk}${body}`);
  const shot = (name: string) => cdp('screenshot', route, path.join(output, `${name}.png`));
  const waitFor = async <T,>(
    body: string,
    ok: (value: T) => boolean,
    label: string,
  ): Promise<T> => {
    const deadline = Date.now() + 90_000;
    let last: T | undefined;
    while (Date.now() < deadline) {
      last = (await probe(body)) as T;
      if (ok(last)) return last;
      await delay(300);
    }
    await shot(`timeout-${label.replace(/\W+/g, '-')}`);
    throw new Error(`${label}: ${JSON.stringify(last)}`);
  };
  // The What's-new card can open over the page at any point after sign-in; a person closes it.
  const dismissNews = async () => {
    if (
      await probe(
        "return all.some(e=>e.matches('whats-new-modal')&&e.shadowRoot?.querySelector('button.primary'));",
      )
    )
      await cdp('click', route, 'whats-new-modal >>> button.primary');
  };
  return { cdp, probe, waitFor, shot, dismissNews, uiUrl: env.FARMSLOT_UI_URL };
}

/** Console errors and page exceptions of the Command Center tab, read over its own CDP socket. */
export async function watchPageErrors(uiUrl: string) {
  const cdpPort = process.env.FARMSLOT_CDP_PORT ?? '9323';
  const tabs = (await (await fetch(`http://127.0.0.1:${cdpPort}/json`)).json()) as Array<{
    url: string;
    type: string;
    webSocketDebuggerUrl: string;
  }>;
  const tab = tabs.find((entry) => entry.type === 'page' && entry.url.startsWith(uiUrl));
  assert.ok(tab, `a Command Center tab on ${uiUrl}`);
  const socket = new WebSocket(tab.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    socket.onopen = resolve;
    socket.onerror = reject;
  });
  const errors: string[] = [];
  socket.onmessage = (event) => {
    const { method, params = {} } = JSON.parse(String(event.data));
    if (method === 'Runtime.consoleAPICalled' && params.type === 'error')
      errors.push(`console: ${JSON.stringify(params.args)}`);
    if (method === 'Runtime.exceptionThrown')
      errors.push(`exception: ${JSON.stringify(params.exceptionDetails)}`);
    if (method === 'Log.entryAdded' && params.entry?.level === 'error')
      errors.push(`log: ${params.entry.text} ${params.entry.url ?? ''}`);
  };
  let id = 0;
  const send = (method: string, params: object = {}) =>
    socket.send(JSON.stringify({ id: ++id, method, params }));
  for (const method of ['Runtime.enable', 'Log.enable', 'Page.enable']) send(method);
  return {
    errors,
    resize: (width: number, height: number) =>
      send('Emulation.setDeviceMetricsOverride', {
        width,
        height,
        deviceScaleFactor: 1,
        mobile: width < 500,
      }),
    reload: () => send('Page.reload'),
    /** Closes the tab with its socket, so a shared browser keeps no dead tab. */
    close: () => {
      send('Page.close');
      socket.close();
    },
  };
}
