// What prove-sidebar-and-close-keys.mjs reads from the page, the keys it presses, and the windows
// it opens.
import { spawn } from 'node:child_process';
import path from 'node:path';

import { CdpWebPage } from '../../../../packages/recipe-runner/src/runtime/cdp.ts';

import { log, temporary, ui, until } from './sessions-proof-stack.mjs';

export const STATE = `const deep=r=>{const a=r.activeElement;return a?.shadowRoot?.activeElement?deep(a.shadowRoot):a;};
  const at=deep(document);const app=document.querySelector('farm-app');
  const links=[...document.querySelectorAll('farm-app > nav > a[data-sidebar-group="primary"]')];
  const css=(e,p)=>e?getComputedStyle(e)[p]:'';
  const grid=all.find(e=>e.tagName==='TERMINAL-SPLIT-VIEW');
  const slot=all.find(e=>e.tagName==='SLOT-VIEW');
  const loaded=n=>performance.getEntriesByType('resource').some(e=>e.name.includes('/'+n+'-')&&e.responseEnd>0);
  return {
    keysReady:loaded('jump-hold')&&loaded('close-topmost'),
    focus:!at||at===document.body?'page':at.closest?.('.xterm')?'terminal':at.dataset?.testid??at.tagName.toLowerCase(),
    draft:at?.value??'',held:app.getAttribute('data-jump-held')??'',expanded:app._sidebarExpanded,
    links:links.map(a=>{const s=a.querySelector('svg'),b=s?.getBoundingClientRect(),l=a.getBoundingClientRect(),k=a.querySelector('.fa-jump-key');
      return {route:a.dataset.sidebarSection,svg:b?b.width+'x'+b.height:'',stroke:css(s,'strokeWidth'),glyph:text(a.querySelector('.fa-nav-icon')),
        centered:b?Math.abs(b.left+b.width/2-l.left-l.width/2)<=1:false,hint:text(a.querySelector('.fa-nav-shortcut')),
        gap:Math.round(l.right-(a.querySelector('.fa-nav-shortcut')?.getBoundingClientRect().right??0)),
        key:k?text(k)+':'+css(k,'opacity'):'',tip:css(a.querySelector('.fa-nav-tip'),'visibility')==='visible'?text(a.querySelector('.fa-nav-tip')):''};}),
    tipShown:(()=>{const t=[...document.querySelectorAll('.fa-nav-tip')].find(e=>css(e,'visibility')==='visible');if(!t)return null;
      const b=t.getBoundingClientRect(),l=t.closest('a').getBoundingClientRect();
      return {text:text(t),clear:b.left>=l.right,level:Math.abs(b.top+b.height/2-l.top-l.height/2)<=2};})(),
    palette:Boolean(id('cc-command-palette')),shortcuts:Boolean(id('keyboard-shortcuts-modal')?.open),
    closeKeys:[...(id('keyboard-shortcuts-modal')?.querySelectorAll('[data-shortcut-id="global.closeTopmost"] kbd,[data-shortcut-id="nav.goto1"] kbd')??[])].map(text),
    quick:Boolean(id('quick-actions-menu')),find:Boolean(id('page-find-overlay')),
    launcher:all.some(e=>e.tagName==='TERMINAL-LAUNCH-VIEW'),manual:all.some(e=>e.tagName==='SLOT-MANUAL-SESSION-MODAL'&&e.shadowRoot?.querySelector('[aria-modal]')),
    inspector:Boolean(id('work-inspector')),plan:Boolean(id('native-live-plan-drawer')),copilot:Boolean(id('cc-copilot-overlay-drawer')),
    annotate:id('dn-annotate')?.getAttribute('aria-pressed')??'',slot:slot?ids('slot-editor-pane').flatMap(p=>[...p.querySelector('tab-bar').shadowRoot.querySelectorAll('[role=tab]')].map(t=>t.dataset.path)).join():null,
    panes:grid?[...grid.shadowRoot.querySelectorAll('[data-pane-key]')].map(e=>e.dataset.paneKey):[],
    active:grid?.shadowRoot.querySelector('[data-pane-focused="true"]')?.dataset.paneKey??'',
    live:all.some(e=>e.tagName==='TERMINAL-VIEW'&&e._attachPhase==='live'),composer:ids('native-message').length,
  };`;

const MODIFIERS = { Alt: 1, Control: 2, Meta: 4, Shift: 8 };
const MODIFIER_CODES = { Alt: 18, Control: 17, Meta: 91, Shift: 16 };
const ARROWS = { ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40 };
/** What Option types on a US Mac keyboard. */
const OPTION_TEXT = {
  1: '¡',
  2: '™',
  3: '£',
  4: '¢',
  5: '∞',
  6: '§',
  7: '¶',
  8: '•',
  9: 'ª',
  w: '∑',
};

export function keyboard(page) {
  const send = (type, event) => page.session.call('Input.dispatchKeyEvent', { type, ...event });
  const modifier = (name, down) =>
    send(down ? 'rawKeyDown' : 'keyUp', {
      key: name,
      code: `${name}Left`,
      modifiers: down ? MODIFIERS[name] : 0,
      windowsVirtualKeyCode: MODIFIER_CODES[name],
    });
  const event = (chord) => {
    const names = chord.split('+');
    const name = names.pop();
    const modifiers = names.reduce((bits, each) => bits | MODIFIERS[each], 0);
    if (name === 'Escape' || name === 'Tab')
      return { key: name, code: name, modifiers, windowsVirtualKeyCode: name === 'Tab' ? 9 : 27 };
    if (name in ARROWS)
      return { key: name, code: name, modifiers, windowsVirtualKeyCode: ARROWS[name] };
    if (name === 'Backspace') return { key: name, code: name, modifiers, windowsVirtualKeyCode: 8 };
    if (name === 'Enter')
      return { key: name, code: name, modifiers, windowsVirtualKeyCode: 13, text: '\r' };
    const digit = /^\d$/.test(name);
    const code = name === '?' ? 'Slash' : `${digit ? 'Digit' : 'Key'}${name.toUpperCase()}`;
    const typed = modifiers & MODIFIERS.Alt ? OPTION_TEXT[name] : undefined;
    const vk = name === '?' ? 191 : name.toUpperCase().charCodeAt(0);
    const text = modifiers & (MODIFIERS.Meta | MODIFIERS.Control) ? undefined : (typed ?? name);
    return {
      key: typed ?? name,
      code,
      modifiers,
      windowsVirtualKeyCode: vk,
      ...(text && { text }),
    };
  };
  const press = async (...chords) => {
    for (const chord of chords) {
      const { text, ...key } = event(chord);
      await send('keyDown', { ...key, ...(text && { text }) });
      await send('keyUp', key);
    }
  };
  return { press, hold: (name) => modifier(name, true), release: (name) => modifier(name, false) };
}

/**
 * CDP cannot emulate `display-mode`, so the page's own query answers as in an installed app's
 * window. `proveRealAppWindow` checks the same query in a real one.
 */
export const APP_WINDOW_STUB = `{const real=window.matchMedia.bind(window);window.matchMedia=q=>
  window.proofAppWindow&&q==='(display-mode: standalone)'?{matches:true}:real(q);}`;
export const setAppWindow = (page, on) =>
  page.evaluate(`window.proofAppWindow=${on};document.querySelector('farm-app').requestUpdate()`);

/** A real Chrome app window, as an installed Command Center opens. */
export async function proveRealAppWindow(token) {
  const port = 9418;
  const chrome = spawn(
    process.env.PROOF_CHROME ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    [
      '--headless=new',
      `--remote-debugging-port=${port}`,
      '--no-first-run',
      '--window-size=1280,860',
      `--user-data-dir=${path.join(temporary, 'app-window')}`,
      `--app=${ui}/#fleet?panels=sidebar`,
    ],
    { stdio: 'ignore' },
  );
  const exited = new Promise((resolve) => chrome.once('exit', resolve));
  try {
    const target = await until(async () => {
      try {
        const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
        return targets.find((each) => each.type === 'page' && each.url.startsWith(ui));
      } catch (error) {
        if (error instanceof TypeError) return null; // Not listening yet.
        throw error;
      }
    }, 'app window');
    const page = await CdpWebPage.connectToTarget(target);
    await page.waitForSelector('.auth-secret', { timeoutMs: 60_000 });
    await page.setInput('.auth-secret', token);
    await page.click('.auth-submit');
    const read = () =>
      page.evaluate(
        `[matchMedia('(display-mode: standalone)').matches,...[...document.querySelectorAll('.fa-nav-shortcut')].map(e=>e.textContent)].join(' ')`,
      );
    await until(
      async () => (await read()) === 'true ⌘1 ⌘2 ⌘3 ⌘4 ⌘5 ⌘6 ⌘7 ⌘8 ⌘9',
      'Cmd hints in a real app window',
    );
    page.session.close();
  } finally {
    chrome.kill();
    await exited;
  }
  log('real app window');
}
