import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const scriptPath = resolve(dirname(fileURLToPath(import.meta.url)), 'deploy-desktop.sh');

function runDeploy(args) {
  return execFileSync('bash', [scriptPath, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

async function createTempGitRepo(t) {
  const dir = await mkdtemp(join(tmpdir(), 'farmslot-deploy-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@farmslot.local'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir });
  await writeFile(join(dir, 'README.md'), 'hello\n');
  execFileSync('git', ['add', 'README.md'], { cwd: dir });
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: dir });
  const headSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim();
  return { dir, headSha };
}

async function writeInstalledBuildInfo(installDir, appName, info) {
  const resourcesDir = join(installDir, appName, 'Contents', 'Resources');
  await mkdir(resourcesDir, { recursive: true });
  await writeFile(join(resourcesDir, 'build-info.json'), JSON.stringify(info));
}

test('deploy-desktop.sh --dry-run plans dev, prod, and both profiles cleanly', async (t) => {
  const { dir } = await createTempGitRepo(t);
  const installDir = join(dir, 'Applications');

  const devOut = runDeploy(['--repo-root', dir, '--install-dir', installDir, '--dry-run']);
  assert.match(devOut, /DRY-RUN: \[dev\] would package with build\/development\.cjs/);
  assert.match(devOut, /Farmslot Dev\.app/);
  assert.doesNotMatch(devOut, /\[prod\]/);

  const bothOut = runDeploy([
    '--repo-root',
    dir,
    '--install-dir',
    installDir,
    '--profile',
    'both',
    '--relaunch',
    '--dry-run',
  ]);
  assert.match(bothOut, /\[dev\] would stop running/);
  assert.match(bothOut, /\[dev\] would relaunch/);
  assert.match(bothOut, /\[prod\] would package with default production config/);
  assert.match(bothOut, /Farmslot\.app/);
});

test('deploy-desktop.sh --skip-if-unchanged skips only when clean HEAD matches installed build-info.json', async (t) => {
  const { dir, headSha } = await createTempGitRepo(t);
  const installDir = await mkdtemp(join(tmpdir(), 'farmslot-deploy-apps-'));
  t.after(() => rm(installDir, { recursive: true, force: true }));

  // Matching clean HEAD -> skips rebuild
  await writeInstalledBuildInfo(installDir, 'Farmslot Dev.app', {
    version: '0.2.0',
    commitSha: headSha,
    builtAt: '2026-12-01T00:00:00.000Z',
    dirty: false,
  });
  const skipped = runDeploy([
    '--repo-root',
    dir,
    '--install-dir',
    installDir,
    '--profile',
    'dev',
    '--skip-if-unchanged',
    '--dry-run',
  ]);
  assert.match(skipped, /SKIP \[dev\]:/);
  assert.match(skipped, /All requested desktop profiles are up to date/);
  assert.doesNotMatch(skipped, /DRY-RUN:/);

  // Mismatched SHA -> rebuilds
  await writeInstalledBuildInfo(installDir, 'Farmslot Dev.app', {
    version: '0.2.0',
    commitSha: '0'.repeat(40),
    builtAt: '2026-12-01T00:00:00.000Z',
    dirty: false,
  });
  const mismatch = runDeploy([
    '--repo-root',
    dir,
    '--install-dir',
    installDir,
    '--profile',
    'dev',
    '--skip-if-unchanged',
    '--dry-run',
  ]);
  assert.doesNotMatch(mismatch, /SKIP \[dev\]:/);
  assert.match(mismatch, /DRY-RUN: \[dev\] would atomically install/);

  // Installed dirty build -> rebuilds even if SHA matches
  await writeInstalledBuildInfo(installDir, 'Farmslot Dev.app', {
    version: '0.2.0',
    commitSha: headSha,
    builtAt: '2026-12-01T00:00:00.000Z',
    dirty: true,
  });
  const dirtyInstalled = runDeploy([
    '--repo-root',
    dir,
    '--install-dir',
    installDir,
    '--profile',
    'dev',
    '--skip-if-unchanged',
    '--dry-run',
  ]);
  assert.match(dirtyInstalled, /DRY-RUN: \[dev\]/);

  // Dirty git working tree -> rebuilds even if installed is clean and matches HEAD
  await writeInstalledBuildInfo(installDir, 'Farmslot Dev.app', {
    version: '0.2.0',
    commitSha: headSha,
    builtAt: '2026-12-01T00:00:00.000Z',
    dirty: false,
  });
  await writeFile(join(dir, 'README.md'), 'modified\n');
  const dirtyRepo = runDeploy([
    '--repo-root',
    dir,
    '--install-dir',
    installDir,
    '--profile',
    'dev',
    '--skip-if-unchanged',
    '--dry-run',
  ]);
  assert.match(dirtyRepo, /DRY-RUN: \[dev\]/);
});

test('deploy-desktop.sh rejects invalid profile names', () => {
  assert.throws(
    () => runDeploy(['--profile', 'bogus', '--dry-run']),
    (error) => error.status === 2 && /Invalid --profile/.test(error.stderr),
  );
});
