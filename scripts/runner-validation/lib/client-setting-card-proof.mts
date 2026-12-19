/**
 * `client-setting` card proof on a running chat stack: the card from a real assistant message changes
 * nothing when it renders, Apply updates the Settings page in a second tab, Undo restores the value
 * saved before, and Show in Settings opens the row. Another admin's client must hear nothing.
 */
import assert from 'node:assert/strict';
import path from 'node:path';

import { WebSocket } from 'ws';

import type { startProofBrowser } from './command-center-proof-browser.mts';
import { walk } from './command-center-proof-browser.mts';

type ProofBrowser = Awaited<ReturnType<typeof startProofBrowser>>;

interface RpcClient {
  call(method: string, params: unknown): Promise<unknown>;
  onEvent(listener: (frame: { event: string; payload: unknown }) => void): () => void;
}

interface CardState {
  count: number;
  state?: string;
  current?: string;
  proposed?: string;
}

const SETTINGS_ROUTE = 'config/settings?setting=chat.composer.shortcut';
const OPENED_HASH = '#config/settings?setting=chat.composer.delivery';
const CARD_STATE = `const cards=all.filter(e=>e.matches('[data-testid=client-setting-card]'));
  const text=id=>cards[0]?.querySelector('[data-testid=client-setting-'+id+']')?.textContent.trim();
  return {count:cards.length,state:cards[0]?.dataset.state,current:text('current'),proposed:text('proposed')};`;
const SETTINGS_VALUE = `return all.find(e=>e.matches('[data-setting-id="chat.composer.delivery"]'))
  ?.querySelector('[aria-pressed=true]')?.textContent.trim().toLowerCase()??null;`;

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function collectUpdates(client: RpcClient) {
  const updates: unknown[] = [];
  client.onEvent(({ event, payload }) => {
    if (event === 'operator.prefs.updated') updates.push(payload);
  });
  return updates;
}

async function proofTabs(origin: string) {
  const port = process.env.FARMSLOT_CDP_PORT ?? '9323';
  const tabs = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()) as {
    url: string;
    webSocketDebuggerUrl: string;
  }[];
  return tabs.filter((tab) => tab.url.startsWith(origin));
}

/** The chat tab moved to the proposed setting's own row. */
async function settingsOpened(origin: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!(await proofTabs(origin)).some((tab) => tab.url.endsWith(OPENED_HASH))) {
    assert.ok(Date.now() < deadline, 'Show in Settings opens the row');
    await delay(100);
  }
}

/** Page errors and console errors of every open tab of the proof UI, since each page loaded. */
async function browserErrors(origin: string): Promise<string[]> {
  const errors: string[] = [];
  const own = await proofTabs(origin);
  assert.ok(own.length >= 2, 'both proof tabs are open');
  for (const tab of own) {
    const socket = new WebSocket(tab.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => socket.once('open', resolve).once('error', reject));
    socket.on('message', (raw) => {
      const { method, params } = JSON.parse(String(raw));
      const failed =
        method === 'Runtime.exceptionThrown' ||
        (method === 'Runtime.consoleAPICalled' && params.type === 'error') ||
        (method === 'Log.entryAdded' && params.entry.level === 'error');
      if (failed) errors.push(JSON.stringify(params).slice(0, 600));
    });
    // Enabling a domain replays what the page reported before this socket opened.
    for (const [id, method] of ['Runtime.enable', 'Log.enable'].entries())
      await new Promise<void>((resolve) => {
        const done = (raw: unknown) => {
          if (JSON.parse(String(raw)).id !== id + 1) return;
          socket.off('message', done);
          resolve();
        };
        socket.on('message', done);
        socket.send(JSON.stringify({ id: id + 1, method }));
      });
    socket.close();
  }
  return errors;
}

export async function proveClientSettingCard(options: {
  browser: ProofBrowser;
  output: string;
  route: string;
  /** Signed in as the person using the browser. */
  operator: RpcClient;
  /** Signed in as another admin. */
  other: RpcClient;
  sendTurn(text: string): Promise<void>;
}) {
  const { browser, output, route, operator, other, sendTurn } = options;
  const { cdp, probe, waitFor, dismissNews, shot } = browser;
  const mine = collectUpdates(operator);
  const theirs = collectUpdates(other);
  const saved = async (client: RpcClient) =>
    (await client.call('operator.prefs.get', {})) as {
      preferences: Record<string, unknown>;
      configured: string[];
    };
  const settingsValue = () => cdp('eval', SETTINGS_ROUTE, `${walk}${SETTINGS_VALUE}`);
  const settingsShow = async (value: string) => {
    const deadline = Date.now() + 10_000;
    let last: unknown;
    do {
      last = await settingsValue();
      if (last === value) return;
      await delay(100);
    } while (Date.now() < deadline);
    assert.fail(`the Settings tab must show ${value}, not ${String(last)}`);
  };
  const cardShows = (state: string, current: string) =>
    waitFor<CardState>(
      CARD_STATE,
      (card) => card.count === 1 && card.state === state && card.current?.toLowerCase() === current,
      `card ${state} with ${current} as the live value`,
    );
  const click = async (id: string) => {
    await dismissNews();
    await cdp('click', route, `[data-testid=client-setting-${id}]`);
  };

  await cdp('goto', SETTINGS_ROUTE, '--new').catch((error: unknown) => console.warn(String(error)));
  await settingsShow('queue');
  // A hidden chat tab does not draw new messages.
  await cdp('focus', route);

  await sendTurn('Propose a setting.');
  const proposed = await cardShows('proposed', 'queue');
  assert.equal(proposed.proposed?.toLowerCase(), 'steer');
  const rendered = await saved(operator);
  assert.deepEqual(rendered.configured, [], 'rendering the card saved nothing');
  assert.deepEqual(mine, [], 'rendering the card changed nothing');
  await dismissNews();
  await probe(
    "all.find(e=>e.matches('[data-testid=client-setting-card]')).scrollIntoView({block:'center'});return true;",
  );
  await shot('setting-card-proposed');

  await click('apply');
  await cardShows('applied', 'steer');
  await settingsShow('steer');
  const applied = await saved(operator);
  assert.equal(applied.preferences['chat.composer.delivery'], 'steer');
  assert.deepEqual(applied.configured, ['chat.composer.delivery']);
  await cdp('screenshot', SETTINGS_ROUTE, path.join(output, 'setting-card-other-tab.png'));
  await shot('setting-card-applied');

  await click('undo');
  await cardShows('proposed', 'queue');
  await settingsShow('queue');
  assert.equal((await saved(operator)).preferences['chat.composer.delivery'], 'queue');

  assert.equal(mine.length, 2, 'one event for Apply and one for Undo');
  assert.deepEqual(theirs, [], "another admin's client hears nothing");
  assert.deepEqual((await saved(other)).configured, []);

  await shot('setting-card-undone');
  await click('open');
  await settingsOpened(browser.uiUrl);
  const row = `${walk}return all.find(e=>e.matches('[data-setting-id="chat.composer.delivery"]'))?.matches(':focus')??false;`;
  const focusDeadline = Date.now() + 10_000;
  while ((await cdp('eval', OPENED_HASH, row)) !== true) {
    assert.ok(Date.now() < focusDeadline, 'the opened Settings page focuses the row');
    await delay(100);
  }
  await cdp('screenshot', OPENED_HASH, path.join(output, 'setting-card-settings-row.png'));
  const errors = await browserErrors(browser.uiUrl);
  assert.deepEqual(errors, [], 'no page or console errors');
  await cdp('goto', route).catch((error: unknown) => console.warn(String(error)));
  return { proposed, applied, events: mine.length, otherAdminEvents: theirs.length, errors };
}
