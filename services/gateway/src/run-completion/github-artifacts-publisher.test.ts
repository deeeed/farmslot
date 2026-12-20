import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

import { sha256File } from '../core/file-hash.js';

// The real upload script against a real git remote: git maps the GitHub SSH address to a folder.
// The gateway copies its environment for child commands when it loads, so this comes first.
const root = mkdtempSync(path.join(tmpdir(), 'github-artifacts-'));
after(() => rmSync(root, { recursive: true, force: true }));
process.env.GIT_CONFIG_GLOBAL = path.join(root, 'gitconfig');
process.env.GIT_CONFIG_NOSYSTEM = '1';
writeFileSync(
  process.env.GIT_CONFIG_GLOBAL,
  `[url "file://${root}/"]\n  insteadOf = git@github.com:\n[user]\n  name = Fixture\n  email = fixture@example.invalid\n[commit]\n  gpgsign = false\n`,
);
// So do the farm's folders, all inside this test's own.
process.env.FARMSLOT_HOME = path.join(root, 'home');
process.env.FARMSLOT_RUNS_DIR = path.join(root, 'runs');
process.env.FARMSLOT_PROJECTS_DIR = path.join(root, 'projects');
mkdirSync(path.join(root, 'projects', 'hooli'), { recursive: true });
writeFileSync(
  path.join(root, 'projects', 'hooli', 'project.json'),
  JSON.stringify({ name: 'hooli', artifacts_repo: 'hooli/evidence' }),
);
await import('../runtime/mock-pty.test-support.js');
const { uploadArtifacts } = await import('./publication-artifacts.js');
const { retainedRunTaskDirectory } = await import('./retained-artifacts.js');
const { retainRunFixture } = await import('../run-engine/test-fixtures.js');
const { makeRun } = await import('./test-fixtures.js');
const { githubArtifactsRepoPublisher } = await import('./github-artifacts-publisher.js');

async function fixture(owner: string) {
  const remote = path.join(root, owner, 'evidence.git');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote]);
  const artifacts = path.join(root, owner, 'artifacts');
  const write = (file: string, body: string) => {
    mkdirSync(path.dirname(path.join(artifacts, file)), { recursive: true });
    writeFileSync(path.join(artifacts, file), body);
  };
  write('stills/after 1.png', 'after');
  write('copy.png', 'after');
  write('before.jpg', 'before');
  write('notes.txt', 'not linked');
  const files = new Map<string, string[]>();
  for (const file of ['stills/after 1.png', 'copy.png', 'before.jpg']) {
    const sha256 = await sha256File(path.join(artifacts, file));
    files.set(sha256, [...(files.get(sha256) ?? []), file]);
  }
  const pushed = () =>
    execFileSync('git', ['-C', remote, 'ls-tree', '-rz', '--name-only', 'main'], {
      encoding: 'utf8',
    })
      .split('\0')
      .filter(Boolean)
      .sort();
  const show = (file: string) =>
    execFileSync('git', ['-C', remote, 'show', `main:${file}`], { encoding: 'utf8' });
  const options = {
    artifactsRepo: `${owner}/evidence`,
    flowType: 'fix-bug' as const,
    runId: '12345678-run',
    prNumber: 42,
  };
  return { artifacts, files, pushed, show, options };
}

test('selected files are staged by digest and pushed once under a new id', async () => {
  const { artifacts, files, pushed, show, options } = await fixture('acme');
  const publisher = githubArtifactsRepoPublisher({ ...options, files });
  assert.deepEqual([publisher.kind, publisher.tiers], ['github-artifacts-repo', ['public']]);
  assert.match(publisher.folder, /^fixes\/42-evidence\/[0-9a-f-]{36}$/u);
  for (const [sha256, [file]] of files) {
    assert.equal(await publisher.has(sha256), false);
    const bytes = readFileSync(path.join(artifacts, file));
    await publisher.putBlob({ sha256, mediaType: 'image/png', bytes: bytes.length }, bytes);
    assert.equal(await publisher.has(sha256), true);
  }
  assert.equal(await publisher.hasPage(publisher.id), false);
  await publisher.putPage(publisher.id, new Map());
  assert.equal(await publisher.hasPage(publisher.id), true);
  const { folder } = publisher;
  assert.deepEqual(
    pushed(),
    ['before.jpg', 'copy.png', 'stills/after 1.png'].map((file) => `${folder}/${file}`),
  );
  assert.equal(show(`${folder}/stills/after 1.png`), 'after');
  const [after] = [...files.keys()];
  assert.equal(
    publisher.fileUrl('stills/after 1.png', after),
    `https://raw.githubusercontent.com/acme/evidence/main/${folder}/stills/after%201.png?sha=${after.slice(0, 16)}`,
  );
  assert.deepEqual(await publisher.resolve(publisher.id), {
    sink: 'github-artifacts-repo',
    bundleId: publisher.id,
    reviewUrl: `https://github.com/acme/evidence/tree/main/${folder}`,
  });
  await publisher.close();
  await assert.rejects(
    publisher.putBlob({ sha256: 'f'.repeat(64), mediaType: 'image/png', bytes: 0 }, Buffer.of()),
    /names no file/u,
  );
});

test('without a selection the folder is pushed whole and nothing is staged', async () => {
  const { artifacts, files, pushed, options } = await fixture('umbrella');
  const publisher = githubArtifactsRepoPublisher({
    ...options,
    flowType: 'review-pr',
    files,
    sourceDir: artifacts,
  });
  for (const sha256 of files.keys()) assert.equal(await publisher.has(sha256), true);
  await publisher.putPage(publisher.id, new Map());
  assert.equal(pushed().length, 4);
  assert.ok(pushed().every((file) => file.startsWith(`reviews/${publisher.id}/`)));
  await publisher.close();
  assert.ok(existsSync(path.join(artifacts, 'notes.txt')));
  await assert.rejects(
    publisher.putPage(publisher.id, new Map([['index.html', Buffer.of()]])),
    /not a review page/u,
  );
});

test('a push that fails is an error, not a set of dead links', async () => {
  const { artifacts, files, options } = await fixture('initech');
  const publisher = githubArtifactsRepoPublisher({
    ...options,
    artifactsRepo: 'initech/missing',
    files,
    sourceDir: artifacts,
  });
  await assert.rejects(publisher.putPage(publisher.id, new Map()), /gh-upload-asset\.sh exited/u);
  assert.equal(await publisher.hasPage(publisher.id), false);
});

test('a pruned file costs an unselected upload its own link, and fails a selected one', async (t) => {
  const { artifacts, pushed } = await fixture('hooli');
  // The links are GitHub's; only the probe that follows the push is answered here.
  t.mock.method(globalThis, 'fetch', async () => new Response(null));
  const run = makeRun({ project: 'hooli', taskFile: path.join(artifacts, '..', 'TASK.md') });
  await retainRunFixture(run);
  const retained = path.join(await retainedRunTaskDirectory(run), 'artifacts');
  chmodSync(retained, 0o700);
  rmSync(path.join(retained, 'before.jpg'));

  const links = await uploadArtifacts(run, 42);
  assert.deepEqual([...links.keys()].sort(), ['copy.png', 'stills/after 1.png']);
  assert.equal(pushed().length, 3, 'The rest of the folder is pushed');
  await assert.rejects(
    uploadArtifacts(run, 42, ['copy.png', 'before.jpg'], { failOnError: true }),
    /artifact upload failed: ENOENT/u,
  );
  assert.equal(pushed().length, 3);
});
