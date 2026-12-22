import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

// Real Git behind a `checkout` that loses a file and still exits 0, as Git does for a blob it
// cannot read. The gateway fixes its command PATH on import, so the stand-in comes first.
const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'farmslot-skills-dirty-')));
const realGit = execFileSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
const bin = path.join(root, 'bin');
mkdirSync(bin);
writeFileSync(
  path.join(bin, 'git'),
  `#!/bin/sh
'${realGit}' "$@" || exit
case " $* " in *' checkout '*)
  while [ "$1" != -C ]; do shift; done
  rm "$2/skills/lost.md"
esac
`,
  { mode: 0o755 },
);
const originalPath = process.env.PATH;
process.env.PATH = `${bin}${path.delimiter}${originalPath}`;
const { removeProtectedSkillsSnapshot, resolveSkillsSourceOverride } =
  await import('./skills-source-override.js');
process.env.PATH = originalPath;
after(() => removeProtectedSkillsSnapshot(root));

test('an incomplete ref checkout is never sealed as a clean snapshot', async () => {
  const base = path.join(root, 'metamask-skills');
  mkdirSync(path.join(base, 'skills'), { recursive: true });
  for (const name of ['kept.md', 'lost.md'])
    writeFileSync(path.join(base, 'skills', name), `${name}\n`);
  const git = (...args: string[]) => execFileSync(realGit, ['-C', base, ...args]);
  git('init', '-q', '-b', 'main');
  git('add', '.');
  git(
    ...['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid'],
    ...['-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'base'],
  );
  const cacheRoot = path.join(root, 'cache');
  const resolve = () =>
    resolveSkillsSourceOverride({ ref: 'main' }, { baseSkillsDir: base, cacheRoot });
  await assert.rejects(resolve(), /incomplete or dirty after checkout; refusing to publish/);
  assert.deepEqual(readdirSync(path.join(cacheRoot, 'skills-overrides')), []);
  // With Git's own checkout again, the refusal left no entry in the way.
  rmSync(path.join(bin, 'git'));
  assert.equal((await resolve()).dirty, false);
});
