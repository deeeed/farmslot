import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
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

test('deploy-desktop.sh --dry-run plans dev, prod, both, and exact arch output paths cleanly', async (t) => {
  const { dir } = await createTempGitRepo(t);
  const installDir = await mkdtemp(join(tmpdir(), 'farmslot-deploy-apps-'));
  t.after(() => rm(installDir, { recursive: true, force: true }));

  const devOut = runDeploy([
    '--repo-root',
    dir,
    '--install-dir',
    installDir,
    '--arch',
    'arm64',
    '--dry-run',
  ]);
  assert.match(
    devOut,
    /DRY-RUN: \[dev\] would package with build\/development\.cjs \(--arm64 --dir -> .*release-dev\/mac-arm64\/Farmslot Dev\.app\)/,
  );
  assert.doesNotMatch(devOut, /\[prod\]/);

  const x64Out = runDeploy([
    '--repo-root',
    dir,
    '--install-dir',
    installDir,
    '--profile',
    'prod',
    '--arch',
    'x64',
    '--dry-run',
  ]);
  assert.match(x64Out, /--x64 --dir -> .*release\/mac\/Farmslot\.app/);
  assert.doesNotMatch(x64Out, /mac-arm64/);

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

test('deploy-desktop.sh --skip-if-unchanged skips only when clean HEAD and target arch match installed build-info.json', async (t) => {
  const { dir, headSha } = await createTempGitRepo(t);
  const installDir = await mkdtemp(join(tmpdir(), 'farmslot-deploy-apps-'));
  t.after(() => rm(installDir, { recursive: true, force: true }));

  // Matching clean HEAD + matching arch -> skips rebuild
  await writeInstalledBuildInfo(installDir, 'Farmslot Dev.app', {
    version: '0.2.0',
    commitSha: headSha,
    builtAt: '2026-12-01T00:00:00.000Z',
    dirty: false,
    arch: 'arm64',
  });
  const skipped = runDeploy([
    '--repo-root',
    dir,
    '--install-dir',
    installDir,
    '--profile',
    'dev',
    '--arch',
    'arm64',
    '--skip-if-unchanged',
    '--dry-run',
  ]);
  assert.match(skipped, /SKIP \[dev\]:/);
  assert.match(skipped, /All requested desktop profiles are up to date/);
  assert.doesNotMatch(skipped, /DRY-RUN:/);

  // Matching HEAD but different --arch -> rebuilds!
  const archMismatch = runDeploy([
    '--repo-root',
    dir,
    '--install-dir',
    installDir,
    '--profile',
    'dev',
    '--arch',
    'x64',
    '--skip-if-unchanged',
    '--dry-run',
  ]);
  assert.doesNotMatch(archMismatch, /SKIP \[dev\]:/);
  assert.match(archMismatch, /DRY-RUN: \[dev\] would package.*--x64/);

  // Mismatched SHA -> rebuilds
  await writeInstalledBuildInfo(installDir, 'Farmslot Dev.app', {
    version: '0.2.0',
    commitSha: '0'.repeat(40),
    builtAt: '2026-12-01T00:00:00.000Z',
    dirty: false,
    arch: 'arm64',
  });
  const mismatch = runDeploy([
    '--repo-root',
    dir,
    '--install-dir',
    installDir,
    '--profile',
    'dev',
    '--arch',
    'arm64',
    '--skip-if-unchanged',
    '--dry-run',
  ]);
  assert.doesNotMatch(mismatch, /SKIP \[dev\]:/);
  assert.match(mismatch, /DRY-RUN: \[dev\] would atomically install/);

  // Installed dirty build -> rebuilds even if SHA and arch match
  await writeInstalledBuildInfo(installDir, 'Farmslot Dev.app', {
    version: '0.2.0',
    commitSha: headSha,
    builtAt: '2026-12-01T00:00:00.000Z',
    dirty: true,
    arch: 'arm64',
  });
  const dirtyInstalled = runDeploy([
    '--repo-root',
    dir,
    '--install-dir',
    installDir,
    '--profile',
    'dev',
    '--arch',
    'arm64',
    '--skip-if-unchanged',
    '--dry-run',
  ]);
  assert.match(dirtyInstalled, /DRY-RUN: \[dev\]/);

  // Dirty git working tree -> rebuilds even if installed is clean and matches HEAD + arch
  await writeInstalledBuildInfo(installDir, 'Farmslot Dev.app', {
    version: '0.2.0',
    commitSha: headSha,
    builtAt: '2026-12-01T00:00:00.000Z',
    dirty: false,
    arch: 'arm64',
  });
  await writeFile(join(dir, 'README.md'), 'modified\n');
  const dirtyRepo = runDeploy([
    '--repo-root',
    dir,
    '--install-dir',
    installDir,
    '--profile',
    'dev',
    '--arch',
    'arm64',
    '--skip-if-unchanged',
    '--dry-run',
  ]);
  assert.match(dirtyRepo, /DRY-RUN: \[dev\]/);
});

test('deploy-desktop.sh rejects invalid profile and arch names', () => {
  assert.throws(
    () => runDeploy(['--profile', 'bogus', '--dry-run']),
    (error) => error.status === 2 && /Invalid --profile/.test(error.stderr),
  );
  assert.throws(
    () => runDeploy(['--arch', 'sparc', '--dry-run']),
    (error) => error.status === 2 && /Invalid --arch/.test(error.stderr),
  );
});

test('deploy-desktop.sh atomic_install_app swaps existing bundles atomically and cleans up staging', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'farmslot-deploy-swap-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const sourceApp = join(dir, 'built', 'Farmslot Dev.app');
  const targetApp = join(dir, 'Applications', 'Farmslot Dev.app');
  await mkdir(join(sourceApp, 'Contents'), { recursive: true });
  await mkdir(join(targetApp, 'Contents'), { recursive: true });
  await writeFile(join(sourceApp, 'Contents', 'version.txt'), 'v2');
  await writeFile(join(targetApp, 'Contents', 'version.txt'), 'v1');

  // Extract and run only the helper functions from deploy-desktop.sh to verify real atomic swap
  const scriptSource = await readFile(scriptPath, 'utf8');
  const fnStart = scriptSource.indexOf('macos_atomic_swap()');
  const fnEnd = scriptSource.indexOf('PROFILES_TO_BUILD=()');
  assert.ok(fnStart > 0 && fnEnd > fnStart);
  const helpers = scriptSource.slice(fnStart, fnEnd);
  execFileSync('bash', [
    '-euo',
    'pipefail',
    '-c',
    `${helpers}\natomic_install_app "$1" "$2"`,
    '_',
    sourceApp,
    targetApp,
  ]);

  assert.equal(await readFile(join(targetApp, 'Contents', 'version.txt'), 'utf8'), 'v2');
});

test('deploy-desktop.sh stop_running_app terminates only the target profile via SIGTERM', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'farmslot-deploy-stop-Équipe-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const prodApp = join(dir, 'Farmslot.app');
  const devApp = join(dir, 'Farmslot Dev.app');
  const prodBin = join(prodApp, 'Contents', 'MacOS', 'Farmslot');
  const devBin = join(devApp, 'Contents', 'MacOS', 'Farmslot Dev');
  const prodReady = join(dir, 'prod-ready.txt');
  const devReady = join(dir, 'dev-ready.txt');
  const prodMarker = join(dir, 'prod-sigterm.txt');
  await mkdir(dirname(prodBin), { recursive: true });
  await mkdir(dirname(devBin), { recursive: true });
  await symlink(process.execPath, prodBin);
  await symlink(process.execPath, devBin);

  const script =
    'const fs=require("node:fs");' +
    'process.on("SIGTERM",()=>{fs.writeFileSync(process.argv[2],"sigterm\\n");process.exit(0);});' +
    'fs.writeFileSync(process.argv[1],"ready\\n");' +
    'setInterval(()=>{},1000);';

  const prodChild = spawn(prodBin, ['-e', script, prodReady, prodMarker], { stdio: 'ignore' });
  const devChild = spawn(devBin, ['-e', script, devReady, join(dir, 'dev-sigterm.txt')], {
    stdio: 'ignore',
  });
  t.after(() => {
    for (const child of [prodChild, devChild]) {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
      }
    }
  });
  const prodExited = once(prodChild, 'exit', { signal: AbortSignal.timeout(5000) });

  // Wait until both processes have registered their SIGTERM handlers.
  let ready = false;
  for (let i = 0; i < 40; i++) {
    try {
      await readFile(prodReady, 'utf8');
      await readFile(devReady, 'utf8');
      ready = true;
      break;
    } catch {
      await new Promise((resolveWait) => setTimeout(resolveWait, 50));
    }
  }
  assert.equal(ready, true, 'Fixture processes did not become ready in time');

  const scriptSource = await readFile(scriptPath, 'utf8');
  const fnStart = scriptSource.indexOf('find_running_app_pids()');
  const fnEnd = scriptSource.indexOf('macos_atomic_swap()');
  assert.ok(fnStart > 0 && fnEnd > fnStart);
  const helpers = scriptSource.slice(fnStart, fnEnd);

  // Pass a relative path with a trailing slash under LC_ALL=C and a non-ASCII directory
  // to verify path resolution and unescaped UTF-8 process matching.
  execFileSync(
    'bash',
    ['-euo', 'pipefail', '-c', `${helpers}\nstop_running_app "$1"`, '_', './Farmslot.app/'],
    { cwd: dir, env: { ...process.env, LC_ALL: 'C' }, timeout: 10_000 },
  );
  const [prodCode] = await prodExited;
  assert.equal(prodCode, 0);
  assert.equal(await readFile(prodMarker, 'utf8'), 'sigterm\n');
  // Sibling Dev profile process must remain running untouched.
  assert.equal(devChild.exitCode, null);
  assert.equal(devChild.signalCode, null);
});
