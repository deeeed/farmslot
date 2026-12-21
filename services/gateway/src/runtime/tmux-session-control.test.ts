import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { after, test } from 'node:test';
import { promisify } from 'node:util';

import { createTmuxSessionArgv } from './tmux-session-control.js';

const run = promisify(execFile);
const root = mkdtempSync('/tmp/tmux-cwd-');
mkdirSync(path.join(root, 'locked'), { mode: 0o000 });
after(() => {
  chmodSync(path.join(root, 'locked'), 0o755);
  rmSync(root, { recursive: true, force: true });
});
const calls = path.join(root, 'calls');
// Stands in for tmux: records its arguments and answers both reads of the script.
mkdirSync(path.join(root, 'bin'));
writeFileSync(
  path.join(root, 'bin/tmux'),
  `#!/bin/sh
printf '%s\\n' "$@" >> '${calls}'
S='<<FARMSLOT_TMUX_FIELD>>'
[ "$1" = new-session ] && printf '%s' "0\${S}0\${S}%1\${S}42" || printf '%s' "sh\${S}title\${S}sh\${S}"
`,
);
chmodSync(path.join(root, 'bin/tmux'), 0o755);

async function create(cwd?: string) {
  writeFileSync(calls, '');
  const [node, ...args] = createTmuxSessionArgv('cc-terminal-test', cwd);
  const { stdout } = await run(node!, args, {
    env: { ...process.env, HOME: root, PATH: `${root}/bin:${process.env.PATH}` },
  });
  const sent = readFileSync(calls, 'utf8').split('\n');
  return { answer: JSON.parse(stdout), startIn: sent[sent.indexOf('-c') + 1], sent };
}

test('the owning machine starts tmux in the chosen folder, or in its home', async () => {
  mkdirSync(path.join(root, 'plain'));
  mkdirSync(path.join(root, 'job#{pid}'));
  const [home, tilde] = [await create(), await create('~/plain')];
  assert.equal(home.startIn, root);
  assert.equal(tilde.startIn, `${root}/plain`);
  assert.equal(tilde.answer.paneId, '%1');
  // tmux expands -c as a format, so a # in a folder name is escaped.
  assert.equal((await create(`${root}/job#{pid}`)).startIn, `${root}/job##{pid}`);
});

test('a folder that cannot be used is refused before tmux runs', async () => {
  writeFileSync(path.join(root, 'file'), '');
  mkdirSync(path.join(root, 'style#[x'));
  symlinkSync('loop', path.join(root, 'loop'));
  for (const [cwd, reason] of [
    [`${root}/gone`, /does not exist/],
    [`${root}/file`, /not a folder/],
    [`${root}/file/below`, /does not exist/],
    [`${root}/locked`, /cannot be opened/],
    [`${root}/loop`, /cannot be opened \(ELOOP\)/],
    [`${root}/${'n'.repeat(300)}`, /cannot be opened \(ENAMETOOLONG\)/],
    [`${root}/style#[x`, /cannot start in a folder/],
    ['relative', /absolute path/],
    [`${root}/a\nb`, /absolute path/],
  ] as const) {
    const { answer, sent } = await create(cwd);
    assert.match(answer.cwdError, reason);
    assert.deepEqual(sent, [''], `tmux was not run for ${cwd}`);
  }
});
