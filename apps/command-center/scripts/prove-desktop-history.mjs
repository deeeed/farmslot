// Back and Forward in the Desktop app: real Electron on the built app, signed in to a private gateway.
// Cmd+[ and Cmd+], Option+Left and Option+Right and the History menu each move one screen, on US and
// French keys, and the menu items are on exactly when there is somewhere to go.
// Run: yarn workspace @farmslot/command-center-desktop build
//      FARMSLOT_CDP_PORT=<port> node --import tsx apps/command-center/scripts/prove-desktop-history.mjs
// DESKTOP_PROOF_ELECTRON names an Electron binary other than the installed one.
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { desktopApp } from './lib/desktop-proof-app.mjs';
import { pressHistory } from './lib/proof-keyboard.mjs';
import { log, runProof, temporary, until } from './lib/sessions-proof-stack.mjs';

const state = path.join(temporary, 'menu.json');
const click = path.join(temporary, 'menu-click');
/** In the app's main process: records the History menu, and clicks the item a file names. */
const HOOK = `const fs=require('node:fs');const {app,BrowserWindow,Menu}=require('electron');
app.whenReady().then(()=>setInterval(()=>{
  const menu=Menu.getApplicationMenu();const win=BrowserWindow.getAllWindows()[0];if(!menu||!win)return;
  const item=id=>menu.getMenuItemById(id);
  if(fs.existsSync(${JSON.stringify(click)})){const id=fs.readFileSync(${JSON.stringify(click)},'utf8');
    if(id){fs.rmSync(${JSON.stringify(click)});item(id).click(undefined,win,win.webContents);}}
  fs.writeFileSync(${JSON.stringify(state)}+'.new',JSON.stringify({back:item('nav-back').enabled,forward:item('nav-forward').enabled}));
  fs.renameSync(${JSON.stringify(state)}+'.new',${JSON.stringify(state)});
},50));`;

async function proveHistory(page) {
  const hash = () => page.evaluate('location.hash');
  const at = (route, label) =>
    until(async () => (await hash()).startsWith(route), `${label}: ${route}`, 5_000).catch(
      async (error) => {
        throw new Error(`${error.message}, at ${await hash()}`);
      },
    );
  const menu = (back, forward, label) =>
    until(
      () => {
        const seen = JSON.parse(readFileSync(state, 'utf8'));
        return seen.back === back && seen.forward === forward;
      },
      `${label}: menu back ${back}, forward ${forward}`,
      5_000,
    );
  await page.evaluate("location.hash='#evals'");
  await at('#evals', 'first screen');
  await page.evaluate("location.hash='#plan'");
  await at('#plan', 'second screen');
  await page.evaluate("location.hash='#config'");
  await at('#config', 'third screen');
  await menu(true, false, 'at the newest screen');
  const ways = {
    'Cmd+brackets': [() => pressHistory(page, '[', 'Meta'), () => pressHistory(page, ']', 'Meta')],
    'Cmd+brackets, French keys': [
      () => pressHistory(page, '[', 'Meta', '^'),
      () => pressHistory(page, ']', 'Meta', '$'),
    ],
    'Option+arrows': [
      () => pressHistory(page, 'ArrowLeft', 'Alt'),
      () => pressHistory(page, 'ArrowRight', 'Alt'),
    ],
    'History menu': [
      () => writeFileSync(click, 'nav-back'),
      () => writeFileSync(click, 'nav-forward'),
    ],
  };
  const failures = [];
  for (const [way, [back, forward]] of Object.entries(ways))
    try {
      await back();
      await at('#plan', way);
      await menu(true, true, way);
      await back();
      await at('#evals', way);
      await forward();
      await at('#plan', way);
      await forward();
      await at('#config', way);
      await menu(true, false, way);
      log('ok', way);
    } catch (error) {
      failures.push(error.message);
      log('FAILED', error.message);
      await page.evaluate("location.hash='#evals'");
      await page.evaluate("location.hash='#plan'");
      await page.evaluate("location.hash='#config'");
      await at('#config', 'again');
    }
  assert.deepEqual(failures, []);
  return { ways: Object.keys(ways) };
}

await runProof(
  'apps/command-center/scripts/sessions-workbench-proof-fixture.mts',
  'return {}',
  ({ token }) => desktopApp(token, HOOK, proveHistory),
);
