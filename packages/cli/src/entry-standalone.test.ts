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

test('farmslot work runs without any other workspace package built', (t) => {
  const home = realpathSync(mkdtempSync(path.join(tmpdir(), 'farmslot-work-alone-')));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q'], { cwd: home });
  const env: NodeJS.ProcessEnv = { ...process.env, OBSERVABLE_WORK_ROOT: path.join(home, 'root') };
  // No tsconfig is found from this directory, so nothing maps @farmslot/* to sources.
  delete env.TSX_TSCONFIG_PATH;
  const run = spawnSync(
    process.execPath,
    [
      '--import',
      import.meta.resolve('tsx'),
      '--import',
      `data:text/javascript,${encodeURIComponent(HOOK)}`,
      ENTRY,
      'work',
      'init',
      '--title',
      'Alone',
      '--json',
    ],
    { cwd: home, env, encoding: 'utf8', timeout: 20_000 },
  );
  assert.equal(run.status, 0, run.stderr);
  const envelope = JSON.parse(run.stdout) as {
    status: string;
    data: { snapshot: { title: string } };
  };
  assert.deepEqual([envelope.status, envelope.data.snapshot.title], ['ok', 'Alone']);
});
