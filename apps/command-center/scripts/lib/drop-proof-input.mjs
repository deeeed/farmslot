// Real pointer, key and socket access to a previewed drop, shared by the drop review proofs.
import { until } from './sessions-proof-stack.mjs';

/** A point inside the on-screen part of an element of the shown drop host (shadow root `r`). */
export const pointIn = (drive, expr, fx = 0.5, fy = 0.5) =>
  until(
    () =>
      drive.read(`const host=all.find(e=>(e.tagName==='CLIPBOARD-PANEL'||e.tagName==='WORKSPACE-DROP-PREVIEW')&&shown(e));
        const r=host?.shadowRoot;const e=r&&(${expr});if(!e)return null;e.scrollIntoView?.({block:'nearest'});
        const b=e.getBoundingClientRect();const top=Math.max(b.top,0),bottom=Math.min(b.bottom,innerHeight);
        if(!b.width||bottom-top<4)return null;
        return {x:Math.round(b.left+b.width*${fx}),y:Math.round(top+(bottom-top)*${fy})};`),
    expr,
  );

export function input(page) {
  const mouse = (type, { x, y }, extra = {}) =>
    page.session.call('Input.dispatchMouseEvent', { type, x, y, button: 'left', ...extra });
  const drag = async (from, to) => {
    await mouse('mouseMoved', from);
    await mouse('mousePressed', from, { clickCount: 1, buttons: 1 });
    for (const share of [0.25, 0.5, 0.75, 1])
      await mouse(
        'mouseMoved',
        { x: from.x + (to.x - from.x) * share, y: from.y + (to.y - from.y) * share },
        { buttons: 1 },
      );
    await mouse('mouseReleased', to, { clickCount: 1 });
  };
  const key = async (name, code, keyCode, modifiers = 0, commands) => {
    const event = { key: name, code, windowsVirtualKeyCode: keyCode, modifiers };
    if (commands) event.commands = commands;
    await page.session.call('Input.dispatchKeyEvent', { type: 'keyDown', ...event });
    await page.session.call('Input.dispatchKeyEvent', { type: 'keyUp', ...event });
  };
  const type = (text) => page.session.call('Input.insertText', { text });
  /** Rests the pointer on a spot: there, then a pixel over, as a hand would. */
  const hover = async (point) => {
    await mouse('mouseMoved', point);
    await new Promise((resolve) => setTimeout(resolve, 100));
    await mouse('mouseMoved', { x: point.x + 1, y: point.y });
  };
  const tap = async (point) => {
    await mouse('mouseMoved', point);
    await mouse('mousePressed', point, { clickCount: 1, buttons: 1 });
    await mouse('mouseReleased', point, { clickCount: 1 });
  };
  return { mouse, drag, key, type, hover, tap };
}

/** Every `native.session.send` request the page puts on its gateway socket. */
export async function watchSends(page) {
  const sends = [];
  await page.session.call('Network.enable');
  page.session.on('Network.webSocketFrameSent', ({ response }) => {
    let frame;
    try {
      frame = JSON.parse(response.payloadData);
    } catch {
      return; // Binary or non-JSON frames are not requests.
    }
    if (frame?.method === 'native.session.send') sends.push(frame.params);
  });
  return sends;
}
