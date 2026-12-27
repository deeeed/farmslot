// Command Center stills at 2x, written to static/img/demos.
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import { open } from '../../../command-center/scripts/lib/sessions-proof-stack.mjs';

export const demos = fileURLToPath(new URL('../../static/img/demos/', import.meta.url));
export const videos = fileURLToPath(new URL('../../static/videos/demos/', import.meta.url));

export const chat = ({ id }) => `#native?sessionId=${id}&executionNodeId=local`;
export const button = (label) =>
  `all.find(e=>e.tagName==='BUTTON'&&shown(e)&&text(e)===${JSON.stringify(label)})`;
export const resize = (page, width, height, deviceScaleFactor = 2) =>
  page.session.call('Emulation.setDeviceMetricsOverride', {
    width,
    height,
    deviceScaleFactor,
    mobile: false,
  });

// The landing page shows the "close" stills: one panel each, enlarged so it reads at half a page.
export async function capture({ page, drive, runs, sessions, until, log }) {
  const size = (...dimensions) => resize(page, ...dimensions);
  const shot = async (name, clip) => {
    const { data } = await page.session.call('Page.captureScreenshot', {
      format: 'png',
      ...(clip ? { clip } : {}),
    });
    writeFileSync(path.join(demos, `${name}.png`), Buffer.from(data, 'base64'));
    log('still', name);
  };
  const visit = async (route, settle = 2500) => {
    await open({ page }, route);
    await delay(settle);
  };

  await size(1600, 1000);
  await visit('#sessions');
  await drive.click(button('2x2'));
  // The latest one opens first.
  for (const name of ['Docs page', 'Android check', 'Waveform colors', 'Lead'])
    await drive.click(
      `ids('session-card-name').find(e=>text(e).startsWith(${JSON.stringify(name.slice(0, 8))}))`,
    );
  await delay(2500);
  await shot('lanes');
  await shot('close-lanes', { x: 390, y: 126, width: 1206, height: 850, scale: 1 });

  await size(1280, 1180);
  await visit(chat(sessions.lead));
  await shot('chat');
  await size(1280, 900);
  await visit(`${chat(sessions.android)}&workPanel=steps`);
  await shot('work');
  await shot('close-work', { x: 872, y: 80, width: 408, height: 325, scale: 2 });
  await visit('#copilot');
  await shot('copilot');
  await size(1600, 860, 1); // Framed pages paint at half size on a scaled headless page.
  await visit('#drops?drop=speaker-colors-board');
  await shot('drops');
  await size(1280, 860);
  await visit('#config/studio-mac');
  await until(
    () => drive.read('return all.some(e=>/% used/.test(e.textContent)&&!e.children.length)'),
    'quota',
    60_000,
  );
  await shot('quota');
  await shot('close-quota', { x: 268, y: 266, width: 856, height: 320, scale: 1.5 });
  await visit('#decisions');
  await shot('needs-you');
  await size(900, 860);
  await delay(800);
  await shot('close-needs-you', { x: 48, y: 84, width: 852, height: 420, scale: 1.5 });
  await size(1280, 860);
  await visit(`#run/${runs.review}`, 4000);
  await drive.read("id('compare-by-ac').scrollIntoView({block:'start'})");
  await delay(800);
  await shot('proof');

  // The board alone, without the page's status bars above it.
  await size(1800, 1240);
  await visit(`#plan?graph=${runs.graph}`);
  for (const view of ['Lanes', 'Map']) {
    await drive.click(button(view));
    await delay(1200);
    const clip = await drive.read(`const at=(find)=>all.find(find).getBoundingClientRect();
      const top=at(e=>/^H\\d$/.test(e.tagName)&&text(e)==='Plan board');
      const right=at(e=>e.tagName==='SELECT'&&shown(e)&&/All projects/.test(text(e))).right;
      return {x:top.x-24,y:top.y-24,width:right-top.x+48,height:820,scale:1};`);
    await shot(`plan-${view.toLowerCase()}`, clip);
  }
}
