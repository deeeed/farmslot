import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { gzipSync } from 'node:zlib';

import { type Header, pack as tarPack } from 'tar-stream';

import { projectAdd } from './add.js';
import { readPackArchive } from './pack-archive.js';
import { ARCHIVE_LIMITS, type ArchiveEntry, validateArchiveEntries } from './pack-archive-rules.js';
import { type ArchiveFormat, writePackArchive } from './pack-archive-write.js';
import { PackOperationError } from './pack-error.js';
import { exportProjectPack } from './pack-export.js';
import { applyPackOperation, planPackOperation } from './pack-operation.js';
import { packFarm, packFiles, readJson, writeFiles } from './pack-operation.test-support.js';
import { projectSourceStatus } from './pack-status.js';
import { workspaceAt } from './workspace.js';

const file = (path: string, content: string | Buffer = 'x', executable = false): ArchiveEntry => ({
  path,
  type: 'file',
  content: Buffer.from(content),
  executable,
});
const link = (path: string, target: string): ArchiveEntry => ({ path, type: 'symlink', target });
const MANIFEST = file('pack.json', '{"name":"team"}');

function scratch(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'pack-archive-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const refused = (reason: RegExp) => (error: unknown) =>
  error instanceof PackOperationError &&
  error.code === 'PACK_INVALID' &&
  reason.test(error.message);

test('archives with unsafe names or links are refused in both formats', async (t) => {
  const dir = scratch(t);
  const cases: Array<[string, ArchiveEntry[], RegExp]> = [
    ['parent', [file('../evil')], /leaves the pack|invalid relative path/],
    ['nested parent', [file('a/../../evil')], /leaves the pack|invalid relative path/],
    ['absolute', [file('/etc/evil')], /absolute path/],
    ['backslash', [file('a\\b')], /backslash|invalid characters/],
    ['git dir', [file('sub/.GIT/hooks/post-checkout')], /\.git component/],
    ['case twin', [file('Readme'), file('README')], /same file/],
    ['case directory twin', [file('Dir/a'), file('dir/b')], /differ only by case/],
    ['file as directory', [file('a'), file('a/b')], /not a directory/],
    ['link out', [link('l', '../outside')], /points outside/],
    ['absolute link', [link('l', '/etc/passwd')], /points outside/],
    ['link through link', [link('l', 'd'), link('m', 'l/../x')], /through another link/],
    ['file under link', [link('l', 'd'), file('l/x')], /not a directory/],
    [
      'deep',
      [
        file(
          Array(ARCHIVE_LIMITS.pathDepth + 1)
            .fill('d')
            .join('/'),
        ),
      ],
      /deeper/,
    ],
  ];
  for (const [name, entries, reason] of cases)
    for (const format of ['zip', 'tar.gz'] satisfies ArchiveFormat[]) {
      const path = join(dir, `case.${format}`);
      writeFileSync(path, await writePackArchive([MANIFEST, ...entries], format));
      await assert.rejects(readPackArchive(path), refused(reason), `${name} (${format})`);
    }
});

test('hard links, devices, bombs, truncated files and archives without a pack are refused', async (t) => {
  const dir = scratch(t);
  const path = join(dir, 'case.tar.gz');
  const tar = async (...entries: Array<Partial<Header> & { name: string }>) => {
    const out = tarPack();
    for (const header of entries) out.entry(header);
    out.finalize();
    const chunks: Buffer[] = [];
    for await (const chunk of out) chunks.push(Buffer.from(chunk as Uint8Array));
    return gzipSync(Buffer.concat(chunks));
  };
  const refuses = async (bytes: Buffer, reason: RegExp) => {
    writeFileSync(path, bytes);
    await assert.rejects(readPackArchive(path), refused(reason), String(reason));
  };
  await refuses(await tar({ name: 'l', type: 'link', linkname: '/etc/passwd' }), /is a link/);
  await refuses(await tar({ name: 'tty', type: 'character-device' }), /character-device/);
  for (const format of ['zip', 'tar.gz'] satisfies ArchiveFormat[])
    await refuses(
      await writePackArchive([MANIFEST, file('zeros', Buffer.alloc(5 * 1024 * 1024))], format),
      /expands more than 100 times/,
    );
  const good = await writePackArchive([MANIFEST, file('a')], 'tar.gz');
  await refuses(good.subarray(0, good.length - 20), /archive refused/);
  await refuses(await writePackArchive([file('readme')], 'zip'), /no pack\.json/);
  await refuses(Buffer.alloc(ARCHIVE_LIMITS.compressedBytes + 1), /larger than 10 MiB/);
  // One wrapping folder, as a hosting site's download has, is stripped.
  assert.deepEqual(
    validateArchiveEntries([file('team-main/pack.json'), file('team-main/a')]).map((e) => e.path),
    ['pack.json', 'a'],
  );
});

test('an exported farm imports elsewhere with the same bytes, and carries nothing of this one', async (t) => {
  const farm = await packFarm(t);
  const product = farm.remote('product', { 'README.md': 'product\n' });
  const pack = farm.remote('team-pack', packFiles(product.url));
  await projectAdd(pack.url, farm.ws, farm.progress, { noSetup: true });
  const project = farm.project();
  writeFiles(project, {
    'fixtures/.env': 'PASSWORD=ignored-by-the-pack-root\n',
    'learnings/notes.md': 'mine\n',
    'tasks/t1/TASK.md': 'mine\n',
    'templates/worker.md': 'edited here\n',
  });
  chmodSync(join(project, 'setup', 'cli.sh'), 0o755);
  const digests = new Set<string>();
  for (const name of ['a.tar.gz', 'b.tar.gz', 'c.zip']) {
    const result = await exportProjectPack('app-farm', farm.ws, { out: join(farm.root, name) });
    assert.equal(
      createHash('sha256').update(readFileSync(result.path)).digest('hex'),
      result.sha256,
    );
    assert.deepEqual(result.files, [
      '.gitignore',
      'pack.json',
      'projects/app-farm/project.json',
      'projects/app-farm/setup/cli.sh',
      'projects/app-farm/templates/review.md',
      'projects/app-farm/templates/worker.md',
    ]);
    digests.add(result.sha256);
  }
  assert.equal(digests.size, 2, 'two exports in one format differ');

  for (const [index, name] of ['a.tar.gz', 'c.zip'].entries()) {
    const other = workspaceAt(join(farm.root, `other-${index}`));
    writeFiles(other.farmslotDir, {
      'scripts/sync-fixtures.sh': '',
      'scripts/setup-slot.sh': '',
      'scripts/preflight-slot.sh': '',
    });
    const plan = await planPackOperation(
      { kind: 'import', source: join(farm.root, name) },
      other,
      farm.progress,
    );
    assert.deepEqual(plan.blockers, []);
    await applyPackOperation({ ...plan, noSetup: true }, other, farm.progress);
    const copy = join(other.projectsDir, 'app-farm');
    assert.equal(readFileSync(join(copy, 'templates/worker.md'), 'utf-8'), 'edited here\n');
    assert.equal(lstatSync(join(copy, 'setup/cli.sh')).mode & 0o111, 0o111);
    assert.deepEqual(readJson(join(copy, 'project.json')), readJson(join(project, 'project.json')));
    const [status] = projectSourceStatus(other);
    assert.match(status.origin?.archiveSha256 ?? '', /^[0-9a-f]{64}$/);
    assert.equal(status.localEdits, 0);
  }

  // A known secret format stops the export and leaves no file behind.
  writeFiles(project, { 'templates/worker.md': `key AKIA${'QWERTYUIOPASDFGH'}\n` });
  const leaky = join(farm.root, 'leaky.zip');
  await assert.rejects(
    exportProjectPack('app-farm', farm.ws, { out: leaky }),
    (error: unknown) =>
      error instanceof PackOperationError &&
      error.code === 'EXPORT_REFUSED' &&
      /templates\/worker\.md/.test(error.message) &&
      !error.message.includes('QWERTY'),
  );
  assert.equal(existsSync(leaky), false);
});
