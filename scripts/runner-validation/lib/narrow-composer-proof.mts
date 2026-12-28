// The `narrow` node of native-chat-queue-cards.mts: at 390x844, in the normal and compact view, no
// part of the composer scrolls sideways, at rest or while a control's tooltip shows, and a reply to
// a relayed message names its sender to the agent.
import assert from 'node:assert/strict';

import type { startProofBrowser, watchPageErrors } from './command-center-proof-browser.mts';

type Browser = Awaited<ReturnType<typeof startProofBrowser>>;

// Every box that can scroll sideways: the page, the conversation, the composer and what it holds.
const overflow = `const view=all.find(e=>e.matches('native-session-view'));const root=view.shadowRoot;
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
  route: string;
  sendTurn: (text: string) => Promise<void>;
}) {
  const { browser, page, route, sendTurn } = options;
  const { cdp, probe, waitFor, shot, dismissNews } = browser;
  await sendTurn('[from: worker-w2] The build is ready for review.');
  // A browser window cannot be this narrow, so the page's own viewport is.
  page.resize(390, 844);
  await waitFor<number>('return innerWidth;', (width) => width === 390, 'a 390px viewport');
  await dismissNews();
  const seen: Record<string, unknown> = {};
  const found: string[] = [];
  for (const compact of [false, true]) {
    const mode = compact ? 'compact' : 'normal';
    await probe(
      `const view=all.find(e=>e.matches('native-session-view'));view.compact=${compact};await view.updateComplete;return true;`,
    );
    const measure = async (state: string) => {
      const value = (await probe(overflow)) as Overflow;
      assert.deepEqual([value.width, value.compact], [390, compact]);
      if (value.over.length) found.push(`${mode} ${state}: ${JSON.stringify(value.over)}`);
      return value;
    };
    const rest = await measure('at rest');
    await cdp('click', route, 'native-session-view >>> [data-testid=native-message]');
    const tooltips = new Set<string>();
    for (const chord of [...Array(8).fill('Shift+Tab'), ...Array(16).fill('Tab')] as string[]) {
      await cdp('key', route, chord);
      const { tooltip } = await measure('with a tooltip');
      if (tooltip) tooltips.add(tooltip);
    }
    assert.ok(tooltips.size >= 3, `composer tooltips shown by keyboard: ${[...tooltips]}`);
    await cdp(
      'click',
      route,
      'native-session-view >>> article.relay [data-testid=native-message-reply]',
    );
    await waitFor<boolean>(
      "return !!all.find(e=>e.matches('[data-testid=native-reply-banner]'))?.textContent.includes('worker-w2');",
      Boolean,
      'reply banner names the sender',
    );
    await measure('while replying');
    await shot(`narrow-${mode}`);
    const text = `On it, ${mode}.`;
    await cdp('fill', route, 'native-session-view >>> [data-testid=native-message]', text);
    await cdp('key', route, 'Meta+Enter');
    seen[mode] = {
      rest,
      tooltips: tooltips.size,
      reply: await waitFor<string>(
        `return all.filter(e=>e.matches('article.user')).map(e=>e.textContent).find(t=>t.includes(${JSON.stringify(text)}))??'';`,
        (value) => value.includes("Replying to worker-w2's message:"),
        'the sent reply names the sender',
      ),
    };
  }
  assert.deepEqual(found, [], 'horizontal overflow');
  assert.deepEqual(page.errors, [], 'console errors');
  return seen;
}
