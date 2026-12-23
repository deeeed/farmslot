// Instructions of a chat, end to end on the built bundle: a private gateway and native host, chats
// on the fixture runner, and real pointer and key input. Proves that the Instructions panel shows
// the very text the runner was started with, that a chip opens the real file (a symlinked AGENTS.md
// its target), that Copy, Escape, × and the backdrop work, that a missing, an empty and an outside
// file say so, and that another chat starts with no preview. The Co-Pilot page shows
// the same for its own session.
// Run: yarn --cwd apps/command-center/ui build
//      FARMSLOT_CDP_PORT=<port> node --import tsx apps/command-center/scripts/prove-instruction-preview.mjs
// WORKBENCH_PROOF_OUTPUT keeps screenshots and results.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import './lib/front-door-stack.mjs';

import {
  log,
  open,
  resize,
  runProof,
  source,
  temporary,
  until,
} from './lib/sessions-proof-stack.mjs';

const STATE = `const dialog=id('instruction-preview');
  return {pill:text(id('native-session-instructions-toggle')),
    files:ids('native-session-instruction-file').map(text),
    prompt:all.find(e=>e.matches?.('.session-instructions-prompt'))?.textContent??'',
    preview:dialog&&{title:text(dialog.querySelector('h2')),path:text(dialog.querySelector('.path')),
      modal:dialog.matches(':modal'),content:id('instruction-preview-content')?.textContent??'',
      alert:text(dialog.querySelector('[role=alert]')),status:text(dialog.querySelector('[role=status]')),
      copy:text(id('instruction-preview-copy')),
      scrolls:(e=>Boolean(e)&&e.scrollHeight>e.clientHeight)(id('instruction-preview-content'))}};`;

const chip = (name) => `ids('native-session-instruction-file').find(e=>text(e)==='${name}')`;
const CLOSE = "id('instruction-preview-close')";
const RULES = `# House rules\n\n${'- Keep it short.\n'.repeat(120)}`;

function workspace(name) {
  const cwd = path.join(temporary, name);
  mkdirSync(cwd);
  writeFileSync(path.join(cwd, 'CLAUDE.md'), RULES);
  symlinkSync('CLAUDE.md', path.join(cwd, 'AGENTS.md'));
  writeFileSync(path.join(cwd, 'GEMINI.md'), '\n');
  const outside = path.join(temporary, `${name}-outside.md`);
  writeFileSync(outside, 'outside the workspace');
  symlinkSync(outside, path.join(cwd, 'SOUL.md'));
  return cwd;
}

async function prove({ call, create, page, drive }) {
  const cwd = workspace('rules');
  const start = (name, extra) =>
    until(() => create({ name, cwd, ...extra }), `chat ${name}`, 90_000);
  const { session } = await start('Ruled chat', { observableWork: true });
  // What the runner itself was started with, as the fixture wrote it down.
  const sent = JSON.parse(readFileSync(path.join(cwd, 'native-start.json'), 'utf8')).params
    .developerInstructions;
  const { session: plain } = await start('Plain chat', {});
  assert.match(sent, /## Observable work/);
  await resize(page, 1280, 860, false);

  const inspect = async (route, label, count = 4) => {
    await open({ page }, route);
    await drive.reach((s) => s.pill.startsWith(`Instructions (${count})`), `${label}: the pill`);
    await drive.click("id('native-session-instructions-toggle')");
    const panel = await drive.reach((s) => s.files.length === count, `${label}: the panel`);
    assert.equal(panel.preview, undefined);
    return panel;
  };
  const show = async (name, check, label) => {
    await drive.click(chip(name));
    const { preview } = await drive.reach((s) => s.preview && check(s.preview), label);
    assert.equal(preview.title, name);
    assert.equal(preview.modal, true);
    log(label, JSON.stringify({ ...preview, content: preview.content.length }));
    return preview;
  };
  const closed = (label, count = 4) =>
    drive.reach((s) => !s.preview && s.files.length === count, label);
  const escape = async () => {
    for (const type of ['rawKeyDown', 'keyUp'])
      await page.session.call('Input.dispatchKeyEvent', {
        type,
        key: 'Escape',
        code: 'Escape',
        windowsVirtualKeyCode: 27,
      });
  };

  const chat = ({ id }) => `#native?sessionId=${id}&executionNodeId=local`;
  const panel = await inspect(chat(session), 'chat');
  assert.deepEqual(panel.files, ['AGENTS.md', 'CLAUDE.md', 'GEMINI.md', 'SOUL.md']);
  assert.equal(panel.prompt, sent, 'the panel shows exactly what the runner got');
  await drive.shot('panel');
  log('appended text', `${sent.length} characters, same as the runner got`);

  const linked = await show('AGENTS.md', (p) => p.content === RULES, 'symlinked file');
  assert.equal(linked.path, `${cwd}/AGENTS.md → CLAUDE.md`);
  assert.equal(linked.scrolls, true, 'a long file scrolls inside the dialog');
  await drive.shot('preview');
  // Kept off the clipboard of the machine that runs the proof.
  await page.evaluate('navigator.clipboard.writeText=async t=>{window.__copied=t;}');
  await drive.click("id('instruction-preview-copy')");
  await drive.reach((s) => s.preview?.copy === 'Copied', 'copied');
  assert.equal(await page.evaluate('window.__copied'), RULES);
  await escape();
  await closed('Escape closes');
  await show('CLAUDE.md', (p) => p.content === RULES, 'regular file');
  await drive.click(CLOSE);
  await closed('× closes');

  await show('GEMINI.md', (p) => p.status === 'GEMINI.md is empty.', 'empty file');
  for (const type of ['mousePressed', 'mouseReleased'])
    await page.session.call('Input.dispatchMouseEvent', {
      ...{ type, x: 8, y: 430, button: 'left', clickCount: 1 },
    });
  await closed('the backdrop closes');
  const outside = await show('SOUL.md', (p) => p.alert, 'link out of the workspace');
  assert.match(outside.alert, /^Could not open SOUL\.md: .*symlinks/);
  assert.equal(outside.content, '');
  await drive.shot('error');
  await drive.click(CLOSE);
  rmSync(path.join(cwd, 'GEMINI.md'));
  await show('GEMINI.md', (p) => /GEMINI\.md/.test(p.alert), 'file deleted since launch');

  // The same page moves to another chat, which was not asked to report its work.
  await page.evaluate(`location.hash=${JSON.stringify(chat(plain))}`);
  await drive.reach((s) => s.hash.includes(plain.id) && s.pill && !s.preview, 'another chat');
  await drive.click("id('native-session-instructions-toggle')");
  const other = await drive.reach((s) => s.prompt, 'its own text');
  assert.doesNotMatch(other.prompt, /## Observable work/);
  assert.match(other.prompt, /^Farmslot skills:/);

  // The Co-Pilot works in this checkout, whose own AGENTS.md is a symlink.
  await call('copilot.configure', { runner: 'codex', model: 'gpt-6.3-astra' });
  const { session: copilot } = await call('copilot.start', { mode: 'start' });
  assert.equal(copilot.runner, 'codex', 'only the fixture runner');
  const own = await inspect('#copilot', 'Co-Pilot page', 2);
  assert.match(own.prompt, /^Farmslot skills:/);
  const rules = readFileSync(path.join(source, 'CLAUDE.md'), 'utf8');
  await show('AGENTS.md', (p) => p.content === rules, 'Co-Pilot page: file');
  await drive.shot('copilot');
  await escape();
  await closed('Co-Pilot page: Escape closes', 2);

  await resize(page, 375, 812, true);
  await inspect(chat(session), 'phone');
  await show('CLAUDE.md', (p) => p.content === RULES, 'phone');
  await drive.shot('phone');
  await call('native.session.close', { sessionId: plain.id, executionNodeId: 'local' });
  return { appended: sent };
}

await runProof('apps/command-center/scripts/sessions-workbench-proof-fixture.mts', STATE, prove, {
  built: true,
});
