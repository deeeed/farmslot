// One Command Center page in its own headless Chrome, driven over one CDP connection with real
// mouse and keyboard input. It records every console error and uncaught exception.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import WebSocket from 'ws';

/**
 * `find(testId)` returns the first visible match, through shadow roots. A name that starts with a
 * dot or a hash is a selector instead, for a page without test ids.
 */
const HELPERS = `const walk=(selector,root=document)=>{for(const e of root.querySelectorAll('*')){if(e.matches(selector)&&e.getClientRects().length)return e;if(e.shadowRoot){const hit=walk(selector,e.shadowRoot);if(hit)return hit;}}return null;};const find=(name)=>walk(/^[.#]/.test(name)?name:'[data-testid="'+name+'"]');`;

interface CdpReply {
  id?: number;
  method?: string;
  error?: { message: string };
  result?: {
    data?: string;
    result?: { value?: unknown };
    exceptionDetails?: { exception?: { description?: string } };
  };
  params?: {
    type?: string;
    frame?: { url: string; parentId?: string };
    args?: Array<{ value?: unknown; description?: string }>;
    exceptionDetails?: { exception?: { description?: string } };
    entry?: { level: string; text: string; url?: string };
  };
}

/** A page that navigates answers no question asked of it before; the next poll asks the new one. */
function whileNavigating(error: unknown): false {
  if (error instanceof Error && /Inspected target navigated or closed/.test(error.message))
    return false;
  throw error;
}

async function connect(url: string, onEvent: (message: CdpReply) => void) {
  const socket = new WebSocket(url);
  await once(socket, 'open');
  const replies = new Map<number, (message: CdpReply) => void>();
  socket.on('message', (data) => {
    const message = JSON.parse(String(data)) as CdpReply;
    if (message.id) replies.get(message.id)?.(message);
    else onEvent(message);
  });
  // A closed page answers nothing more: fail its calls instead of waiting for them.
  socket.on('close', () => {
    for (const settle of replies.values()) settle({ error: { message: 'the page closed' } });
  });
  let id = 0;
  const call = async (method: string, params: object = {}) => {
    if (socket.readyState !== WebSocket.OPEN) throw new Error(`${method}: the page closed`);
    const reply = await new Promise<CdpReply>((resolve) => {
      replies.set(++id, resolve);
      socket.send(JSON.stringify({ id, method, params }));
    });
    if (reply.error) throw new Error(`${method}: ${reply.error.message}`);
    return reply.result;
  };
  return { socket, call };
}

export async function openProofPage(options: {
  checkout: string;
  /** Holds the browser profile. */
  root: string;
  /** Receives screenshots. */
  evidence: string;
  cdpPort: number;
  url: string;
}) {
  const { checkout, evidence, cdpPort } = options;
  execFileSync('bash', [path.join(checkout, 'apps/command-center/scripts/debug-chrome.sh')], {
    cwd: checkout,
    env: {
      ...process.env,
      FARMSLOT_CDP_PORT: String(cdpPort),
      FARMSLOT_CDP_PROFILE: path.join(options.root, 'chrome'),
      FARMSLOT_CDP_HEADLESS: '1',
      FARMSLOT_UI_URL: options.url,
    },
    timeout: 30_000,
    stdio: 'pipe',
  });
  return attachProofPage({ evidence, cdpPort, match: (url) => url.startsWith(options.url) });
}

/** Drives the open page whose address `match` accepts, in Chrome or in the Desktop app. */
export async function attachProofPage(options: {
  evidence: string;
  cdpPort: number;
  match: (url: string) => boolean;
}) {
  const { evidence, cdpPort } = options;
  const read = async <T,>(what: string): Promise<T> =>
    (await fetch(`http://127.0.0.1:${cdpPort}/json${what}`)).json() as Promise<T>;
  const tabs = await read<Array<{ type: string; url: string; webSocketDebuggerUrl: string }>>('');
  const tab = tabs.find(({ type, url }) => type === 'page' && options.match(url));
  assert(tab, `no such page among ${tabs.map(({ url }) => url).join(', ')}`);

  let address = tab.url;
  const errors: string[] = [];
  const record = (error: string) => errors.push(`${error} (at ${address})`);
  const page = await connect(tab.webSocketDebuggerUrl, ({ method, params }) => {
    if (method === 'Page.frameNavigated' && !params?.frame?.parentId)
      address = params?.frame?.url ?? address;
    if (method === 'Runtime.exceptionThrown')
      record(params?.exceptionDetails?.exception?.description ?? 'exception');
    if (method === 'Runtime.consoleAPICalled' && params?.type === 'error')
      record((params.args ?? []).map((arg) => arg.value ?? arg.description).join(' '));
    if (method === 'Log.entryAdded' && params?.entry?.level === 'error')
      record(`${params.entry.text} ${params.entry.url ?? ''}`);
  });
  for (const domain of ['Runtime.enable', 'Log.enable', 'Page.enable']) await page.call(domain);

  const evaluate = async <T,>(body: string): Promise<T> => {
    const reply = await page.call('Runtime.evaluate', {
      expression: `(async()=>{${HELPERS}${body}})()`,
      awaitPromise: true,
      returnByValue: true,
    });
    const failed = reply?.exceptionDetails;
    if (failed) throw new Error(failed.exception?.description ?? `could not evaluate: ${body}`);
    return reply?.result?.value as T;
  };
  const shot = async (name: string) => {
    const { data = '' } = (await page.call('Page.captureScreenshot', { format: 'png' })) ?? {};
    await writeFile(path.join(evidence, `${name}.png`), Buffer.from(data, 'base64'));
  };
  const until = async (what: string, check: () => Promise<unknown>, timeoutMs = 20_000) => {
    for (const deadline = Date.now() + timeoutMs; Date.now() < deadline; await delay(100))
      if (await check().catch(whileNavigating)) return;
    await shot('failure');
    throw new Error(`${what} did not happen at ${await evaluate<string>('return location.hash;')}`);
  };
  const text = (testId: string) =>
    evaluate<string | null>(
      `return find(${JSON.stringify(testId)})?.textContent.replace(/\\s+/g,' ').trim()??null;`,
    );
  /** Checks and measures in one evaluation: a render in between may replace the element. */
  const point = async (testId: string) => {
    let at: { x: number; y: number } | null = null;
    await until(`an enabled ${testId}`, async () => {
      at = await evaluate(
        `const e=find(${JSON.stringify(testId)});if(!e||e.disabled)return null;e.scrollIntoView({block:'center'});const r=e.getBoundingClientRect();return{x:r.x+Math.min(r.width/2,200),y:r.y+r.height/2};`,
      );
      return at;
    });
    assert(at);
    return at;
  };
  const click = async (testId: string) => {
    const at = { ...(await point(testId)), button: 'left', clickCount: 1 };
    for (const type of ['mousePressed', 'mouseReleased'])
      await page.call('Input.dispatchMouseEvent', { type, ...at });
  };
  return {
    errors,
    evaluate,
    until,
    text,
    click,
    shot,
    /** Replace a field's text by typing. */
    async type(testId: string, value: string) {
      await click(testId);
      await evaluate(`find(${JSON.stringify(testId)}).select();`);
      await page.call('Input.insertText', { text: value });
    },
    async press(key: 'Enter') {
      const event = { key, code: key, windowsVirtualKeyCode: 13, text: '\r' };
      for (const type of ['keyDown', 'keyUp'])
        await page.call('Input.dispatchKeyEvent', { type, ...event });
    },
    goto: (hash: string) => evaluate(`location.hash=${JSON.stringify(hash)};`),
    reload: () => page.call('Page.reload'),
    resize: (width: number, height: number) =>
      page.call('Emulation.setDeviceMetricsOverride', {
        width,
        height,
        deviceScaleFactor: 1,
        mobile: width < 500,
      }),
    /** Elements of `tag` that stick out of the window and no scroller holds. */
    clipped: (tag: string) =>
      evaluate<string[]>(
        `const out=[];const scan=(node,held)=>{for(const e of node.children??[]){const o=getComputedStyle(e).overflowX,r=e.getBoundingClientRect();if(!held&&r.width&&r.right>innerWidth+1)out.push(e.tagName.toLowerCase()+'.'+e.className+' '+Math.round(r.right));const inner=held||o==='auto'||o==='scroll';scan(e,inner);if(e.shadowRoot)scan(e.shadowRoot,inner);}};const host=walk(${JSON.stringify(tag)});if(!host)return['no '+${JSON.stringify(tag)}];scan(host.shadowRoot??host,false);return out.slice(0,10);`,
      ),
    /** Leaves the page open. */
    detach: () => page.socket.close(),
    async close() {
      const { webSocketDebuggerUrl } = await read<{ webSocketDebuggerUrl: string }>('/version');
      page.socket.close();
      const browser = await connect(webSocketDebuggerUrl, () => {});
      const closed = once(browser.socket, 'close');
      await browser.call('Browser.close');
      await closed;
    },
  };
}

export type ProofPage = Awaited<ReturnType<typeof openProofPage>>;
