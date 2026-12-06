import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const SCRIPT_PATH = fileURLToPath(new URL('./check-docs-hygiene.mjs', import.meta.url));

function initGitRepo(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'docs-hygiene-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const init = spawnSync('git', ['init', '-q'], { cwd: dir, encoding: 'utf8' });
  assert.equal(init.status, 0, init.stderr);
  return dir;
}

function trackFile(dir, rel, contents) {
  const full = path.join(dir, rel);
  mkdirSync(path.dirname(full), { recursive: true });
  writeFileSync(full, contents);
  const add = spawnSync('git', ['add', '-f', rel], { cwd: dir, encoding: 'utf8' });
  assert.equal(add.status, 0, add.stderr);
}

function untrackFile(dir, rel) {
  const rm = spawnSync('git', ['rm', '-q', '--cached', rel], { cwd: dir, encoding: 'utf8' });
  assert.equal(rm.status, 0, rm.stderr);
  rmSync(path.join(dir, rel), { force: true });
}

function runScript(dir, extraArgs = []) {
  return spawnSync(process.execPath, [SCRIPT_PATH, '--root', dir, ...extraArgs], {
    cwd: dir,
    encoding: 'utf8',
  });
}

test('allows docs/assets media, blocks new docs media and >200KB JSON dumps, and always blocks .omc/.omx/*.tmp', (t) => {
  const dir = initGitRepo(t);
  mkdirSync(path.join(dir, 'scripts/quality'), { recursive: true });

  // Legitimate diagram in docs/assets/ and small JSON are permitted without baselining
  trackFile(dir, 'docs/assets/architecture.png', Buffer.from([137, 80, 78, 71]));
  trackFile(dir, 'docs/reference/small.json', '{"ok":true}\n');
  // Legacy media & large JSON frozen in baseline
  trackFile(dir, 'docs/operations/evidence/legacy.png', Buffer.from([137, 80, 78, 71]));
  trackFile(
    dir,
    'docs/operations/evidence/legacy-big.json',
    JSON.stringify({ data: 'x'.repeat(210 * 1024) }),
  );

  const update = runScript(dir, ['--update-baseline']);
  assert.equal(update.status, 0, update.stderr);

  const clean = runScript(dir, ['--strict-stale']);
  assert.equal(clean.status, 0, clean.stderr + clean.stdout);

  // New tracked PNG outside docs/assets/ fails
  trackFile(dir, 'docs/operations/evidence/new-shot.png', Buffer.from([137, 80, 78, 71]));
  const mediaFail = runScript(dir);
  assert.equal(mediaFail.status, 1, 'new docs screenshot must fail');
  assert.match(mediaFail.stderr, /MEDIA: docs\/operations\/evidence\/new-shot\.png/);
  untrackFile(dir, 'docs/operations/evidence/new-shot.png');

  // New tracked >200KB JSON under docs/ fails
  trackFile(
    dir,
    'docs/operations/evidence/new-dump.json',
    JSON.stringify({ payload: 'y'.repeat(205 * 1024) }),
  );
  const jsonFail = runScript(dir);
  assert.equal(jsonFail.status, 1, 'new >200KB docs JSON must fail');
  assert.match(jsonFail.stderr, /LARGE-JSON: docs\/operations\/evidence\/new-dump\.json/);
  untrackFile(dir, 'docs/operations/evidence/new-dump.json');

  // Tracked .omc/ scratch file fails
  trackFile(dir, '.omc/state.json', '{}');
  const omcFail = runScript(dir);
  assert.equal(omcFail.status, 1, 'tracked .omc/ file must fail');
  assert.match(omcFail.stderr, /SCRATCH \(scratch-dir\): \.omc\/state\.json/);
  untrackFile(dir, '.omc/state.json');

  // Tracked .omx/ scratch file fails
  trackFile(dir, '.omx/cache.txt', 'scratch');
  const omxFail = runScript(dir);
  assert.equal(omxFail.status, 1, 'tracked .omx/ file must fail');
  assert.match(omxFail.stderr, /SCRATCH \(scratch-dir\): \.omx\/cache\.txt/);
  untrackFile(dir, '.omx/cache.txt');

  // Tracked root *.tmp file fails
  trackFile(dir, 'scratch.tmp', 'temp');
  const tmpFail = runScript(dir);
  assert.equal(tmpFail.status, 1, 'tracked root *.tmp file must fail');
  assert.match(tmpFail.stderr, /SCRATCH \(tmp-file\): scratch\.tmp/);
  untrackFile(dir, 'scratch.tmp');

  // Removing a baselined legacy media file passes in default mode, fails under --strict-stale
  untrackFile(dir, 'docs/operations/evidence/legacy.png');
  const removedPass = runScript(dir);
  assert.equal(removedPass.status, 0, removedPass.stderr + removedPass.stdout);
  assert.match(removedPass.stderr, /stale media: docs\/operations\/evidence\/legacy\.png/);

  const strictFail = runScript(dir, ['--strict-stale']);
  assert.equal(strictFail.status, 1, '--strict-stale must fail on stale baseline entries');
});
