// Links inside an HTML drop in the Desktop app: real Electron on the built app, signed in to a private
// gateway. Farmslot links and that gateway's `/#…` and `/drops/` addresses open in the app, with Back,
// whether the drop's link script takes the click or the click asks the app for a new window; no login
// form, no 401 and no browser. A web link still goes to the browser, which is only recorded here.
// Run: yarn workspace @farmslot/command-center-desktop build
//      FARMSLOT_CDP_PORT=<port> node --import tsx apps/command-center/scripts/prove-desktop-drop-links.mjs
// DESKTOP_PROOF_ELECTRON names an Electron binary other than the installed one.
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { desktopApp } from './lib/desktop-proof-app.mjs';
import { dropFrame, STATE, targets } from './lib/drop-proof-frame.mjs';
import { input } from './lib/drop-proof-input.mjs';
import { driver, log, runProof, temporary, until, url } from './lib/sessions-proof-stack.mjs';

const gateway = url.replace('ws:', 'http:');
const WEB = 'https://github.com/deeeed/farmslot';
const LINKS = {
  view: 'farmslot://view/#drops?drop=links-target',
  route: `${gateway}/#drops?drop=links-target`,
  drop: `${gateway}/drops/links-target`,
  fleet: `${gateway}/#fleet`,
};
const links = Object.entries({ ...LINKS, web: WEB });
const BOARD = `<!doctype html><style>a,button{display:block;margin:6px;padding:6px}</style>
${links.map(([id, href]) => `<a id="${id}" target="_blank" href="${href}">${id}</a>`).join('')}
${links.map(([id, href]) => `<button id="${id}Window" onclick="window.open('${href}')">${id} window</button>`).join('')}`;
const TARGET = '<!doctype html><h1 id="arrived">Target drop</h1>';

const opened = path.join(temporary, 'opened-externally.txt');
const external = () =>
  existsSync(opened) ? readFileSync(opened, 'utf8').split('\n').filter(Boolean) : [];

/** The app must not open the operator's browser, so that call is recorded instead. */
const RECORD = `require('electron').shell.openExternal=async(url)=>require('node:fs').appendFileSync(${JSON.stringify(opened)},url+'\\n');`;

async function proveDesktop(page, port, id) {
  const drive = driver(page, STATE);
  const keys = input(page);
  const errors = [];
  const refused = [];
  await page.session.call('Network.enable');
  page.session.on('Network.responseReceived', ({ response }) => {
    if (response.status === 401) refused.push(response.url.split('?')[0]);
  });
  await drive.click("named('BUTTON','Got it')");
  const signedIn = async (label) => {
    assert.equal(await drive.read(`return all.some(e=>e.matches('.auth-secret'))`), false, label);
    assert.deepEqual(refused, [], `${label}: no 401`);
  };
  const board = async () => {
    await page.evaluate(`location.hash='#drops?drop=${id}'`);
    const at = await drive.reach((s) => s.title === 'links-board' && s.src, 'board');
    return { at, frame: await dropFrame(drive, errors, port) };
  };

  const arrived = {};
  for (const link of Object.keys(LINKS).flatMap((name) => [name, `${name}Window`])) {
    const fleet = link.startsWith('fleet');
    const { at, frame } = await board();
    await frame.tap(keys, link);
    frame.close();
    const there = await drive
      .reach((s) => (fleet ? /^#fleet\b/.test(s.hash) : s.title === 'links-target' && s.src), link)
      .catch((error) => {
        throw new Error(`${error.message}, opened in a browser: ${external()}`);
      });
    if (!fleet) {
      const landed = await dropFrame(drive, errors, port);
      const text = await landed.read(`document.getElementById('arrived').textContent`);
      assert.equal(text, 'Target drop');
      landed.close();
    }
    assert.equal(there.path, '/cc/');
    await signedIn(link);
    if (link === 'dropWindow') await drive.shot('desktop-target');
    await page.evaluate('history.back()');
    const back = await drive.reach((s) => s.title === 'links-board' && s.src, `${link} Back`);
    assert.equal(back.hash, at.hash);
    arrived[link] = there.hash;
    log(link);
  }
  assert.deepEqual(external(), [], 'no in-app link reached the browser');

  for (const link of ['web', 'webWindow']) {
    const { at, frame } = await board();
    const before = external().length;
    await frame.tap(keys, link);
    await until(() => external().length > before, `${link} in the browser`);
    frame.close();
    assert.equal((await drive.state()).hash, at.hash, `${link} leaves the app where it was`);
  }
  assert.deepEqual(external(), [WEB, WEB]);
  const windows = (await targets(port)).filter((entry) => entry.type === 'page');
  assert.equal(windows.length, 1, 'one window');
  await signedIn('at the end');
  assert.deepEqual(errors, []);
  log('Desktop links', JSON.stringify(arrived));
  return { arrived, external: external() };
}

async function prove({ call, token }) {
  const push = async (slug, body) =>
    (
      await call('drop.push', {
        kind: 'artifact',
        label: slug,
        slug,
        artifact: {
          contentType: 'text/html',
          contentBase64: Buffer.from(body).toString('base64'),
        },
      })
    ).drop;
  await push('links-target', TARGET);
  const { id } = await push('links-board', BOARD);
  return desktopApp(token, RECORD, (page, port) => proveDesktop(page, port, id));
}

await runProof('apps/command-center/scripts/sessions-workbench-proof-fixture.mts', STATE, prove, {
  built: true,
});
