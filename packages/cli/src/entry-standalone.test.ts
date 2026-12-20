import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ENTRY = fileURLToPath(new URL('./entry.ts', import.meta.url));
const RUNTIME = fileURLToPath(
  new URL('../../agent-runtime/src/observable-work/index.ts', import.meta.url),
);

/**
 * Resolves the one package `work` is built on to its sources and refuses every other workspace
 * package, as a plain `tsx entry.ts` call does outside this checkout, where no tsconfig `paths`
 * apply and each other package would need a dist/ build.
 */
const HOOK = `
import { registerHooks } from 'node:module';
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === '@farmslot/agent-runtime/observable-work')
      return { url: ${JSON.stringify(pathToFileURL(RUNTIME).href)}, shortCircuit: true };
    if (specifier.startsWith('@farmslot/'))
      throw new Error('work loaded an unrelated workspace package: ' + specifier);
    return next(specifier, context);
  },
});`;

interface Envelope {
  status: string;
  exitCode: number;
  data: { snapshot: { id: string; title: string }; verifiedPass?: boolean };
}

test('farmslot work runs without any other workspace package built', (t) => {
  const home = realpathSync(mkdtempSync(path.join(tmpdir(), 'farmslot-work-alone-')));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], {
      cwd: home,
      env: { PATH: process.env.PATH, HOME: home },
    });
  git('init', '-q');
  git('-c', 'commit.gpgsign=false', 'commit', '-q', '--allow-empty', '-m', 'first');
  const root = path.join(home, 'root');
  const env: NodeJS.ProcessEnv = { ...process.env, OBSERVABLE_WORK_ROOT: root };
  // No tsconfig is found from this directory, so nothing maps @farmslot/* to sources.
  delete env.TSX_TSCONFIG_PATH;
  const hook = `data:text/javascript,${encodeURIComponent(HOOK)}`;
  const work = (...args: string[]): Envelope => {
    const run = spawnSync(
      process.execPath,
      ['--import', import.meta.resolve('tsx'), '--import', hook, ENTRY, 'work', ...args, '--json'],
      { cwd: home, env, encoding: 'utf8', timeout: 20_000 },
    );
    assert.ok(run.stdout, run.stderr);
    return JSON.parse(run.stdout) as Envelope;
  };
  const created = work('init', '--title', 'Alone');
  assert.deepEqual([created.status, created.data.snapshot.title], ['ok', 'Alone']);
  const { id } = created.data.snapshot;
  assert.equal(work('prove', id, '--if-seq', '1', '--', 'true').exitCode, 0);
  // An explicit evidence folder still loads nothing beyond the runtime for a captured command.
  const store = path.join(root, id, 'evidence');
  const verified = work('verify', id, '--store', store, '--require-pass');
  assert.deepEqual([verified.exitCode, verified.data.verifiedPass], [0, true]);
});
