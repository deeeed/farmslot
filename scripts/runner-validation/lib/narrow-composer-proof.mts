// The `narrow` node of native-chat-queue-cards.mts: at 390x844, in the normal and compact view, no
// part of the composer scrolls sideways, at rest or while a control's tooltip shows, and a reply to
// a relayed message names its sender to the agent.
import assert from 'node:assert/strict';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import {
  type startProofBrowser,
  walk,
  type watchPageErrors,
} from './command-center-proof-browser.mts';

type Browser = Awaited<ReturnType<typeof startProofBrowser>>;

// Every box that can scroll sideways: the page, the conversation, the composer and what it holds.
const overflow = (
  view: string,
) => `const view=all.find(e=>e.matches('${view}'));const root=view.shadowRoot;
  const composer=root.querySelector('.composer');
  const boxes=[document.documentElement,view,composer.parentElement,composer,...composer.querySelectorAll('*')];
  const focused=root.activeElement;
  return {width:innerWidth,compact:view.hasAttribute('compact'),client:composer.clientWidth,
    scroll:composer.scrollWidth,
    tooltip:!!focused&&composer.contains(focused)&&!!focused.dataset.tooltip&&
      getComputedStyle(focused,'::after').visibility==='visible'?focused.dataset.tooltip:null,
    over:boxes.filter(e=>(e===document.documentElement||getComputedStyle(e).overflowX!=='visible')&&
      !e.matches('.sr-only')&&getComputedStyle(e).textOverflow!=='ellipsis'&&e.clientWidth>0&&e.scrollWidth>e.clientWidth)
      .map(e=>[e.tagName.toLowerCase()+'.'+e.className,e.scrollWidth-e.clientWidth])};`;
interface Overflow {
  width: number;
  compact: boolean;
  client: number;
  scroll: number;
  tooltip: string | null;
  over: [string, number][];
}

export async function proveNarrowComposer(options: {
  browser: Browser;
  page: Awaited<ReturnType<typeof watchPageErrors>>;
  output: string;
  route: string;
  session: { id: string; executionNodeId: string };
  sendTurn: (text: string) => Promise<void>;
}) {
  const { browser, page, output, session, sendTurn } = options;
  const { cdp } = browser;
  await sendTurn('[from: worker-w2] The build is ready for review.');
  // A browser window cannot be this narrow, so the page's own viewport is.
  page.resize(390, 844);
  await browser.waitFor<number>('return innerWidth;', (width) => width === 390, '390px viewport');
  await browser.dismissNews();
  const seen: Record<string, unknown> = {};
  const found: string[] = [];
  /** Checks the composer `view` shows at `route`; `host` leads clicks into its shadow root. */
  const prove = async (mode: string, route: string, view: string, host = '') => {
    const probe = (body: string) => cdp('eval', route, `${walk}${body}`);
    const until = async (body: string, label: string) => {
      const deadline = Date.now() + 30_000;
      for (;;) {
        const value = await probe(body);
        if (value) return value;
        assert.ok(Date.now() < deadline, `Timed out: ${label} in the ${mode} view`);
        await delay(300);
      }
    };
    const inView = `const root=all.find(e=>e.matches('${view}'))?.shadowRoot;`;
    const message = `${host}${view} >>> [data-testid=native-message]`;
    const relayReply = 'article.relay [data-testid=native-message-reply]';
    const measure = async (state: string) => {
      const value = (await probe(overflow(view))) as Overflow;
      assert.equal(value.width, 390);
      if (value.over.length) found.push(`${mode} ${state}: ${JSON.stringify(value.over)}`);
      return value;
    };
    await until(`${inView}return !!root?.querySelector('${relayReply}');`, 'relayed message');
    // A pane that is still loading mounts its view again and moves the message box.
    await until(
      `const box=()=>walk(document).find(e=>e.matches('${view}'))?.shadowRoot.querySelector('[data-testid=native-message]');
       const before=box(), top=before?.getBoundingClientRect().top;
       await new Promise(resolve=>setTimeout(resolve,1000));
       return !!before&&before===box()&&!before.disabled&&before.getBoundingClientRect().top===top;`,
      'settled message box',
    );
    await cdp('click', route, message);
    const rest = await measure('at rest');
    const tooltips = new Set<string>();
    for (const chord of [...Array(6).fill('Shift+Tab'), ...Array(10).fill('Tab')] as string[]) {
      await cdp('key', route, chord);
      const { tooltip } = await measure('with a tooltip');
      if (tooltip) tooltips.add(tooltip);
    }
    assert.ok(tooltips.size >= 3, `${mode} tooltips shown by keyboard: ${[...tooltips]}`);
    await cdp('click', route, `${host}${view} >>> ${relayReply}`);
    await until(
      `${inView}return !!root.querySelector('[data-testid=native-reply-banner]')?.textContent.includes('worker-w2');`,
      'reply banner naming the sender',
    );
    await measure('while replying');
    await cdp('screenshot', route, path.join(output, `narrow-${mode}.png`));
    const text = `On it, ${mode}.`;
    await cdp('fill', route, message, text);
    await cdp('key', route, 'Meta+Enter');
    const reply = String(
      await until(
        `${inView}return [...root.querySelectorAll('article.user')].map(e=>e.textContent).find(t=>t.includes(${JSON.stringify(text)}));`,
        'sent reply',
      ),
    );
    assert.ok(reply.includes("Replying to worker-w2's message:"), reply);
    seen[mode] = { rest, tooltips: tooltips.size, reply: reply.replace(/\s+/g, ' ').trim() };
  };
  await prove('normal', options.route, 'native-session-view:not([compact])');
  // The Sessions split view shows the same conversation in a compact pane.
  const pane = encodeURIComponent(`${session.executionNodeId}:${session.id}`);
  const sessions = `terminal?nativePanes=${pane}`;
  await cdp('goto', sessions);
  try {
    await prove('compact', 'terminal', 'native-session-view[compact]', 'terminal-split-view >>> ');
  } catch (error) {
    await cdp('screenshot', 'terminal', path.join(output, 'narrow-compact-failed.png'));
    throw error;
  } finally {
    await cdp('goto', options.route);
  }
  assert.deepEqual(found, [], 'horizontal overflow');
  assert.deepEqual(page.errors, [], 'console errors');
  return seen;
}
