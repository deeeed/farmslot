import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { runTimedSteps } from './lib/step-timing.mjs';
import { ciParitySteps } from './ci-local.mjs';
import { testFiles } from './full-ci-commands.mjs';
import { workspaceSuiteFiles } from './workspace-test-targets.mjs';

test('local parity scopes formatting without dropping global checks and stops at a failure', (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'ci-local-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const changed = 'apps/command-center/ui/changed.ts';
  const deleted = 'apps/command-center/ui/deleted.ts';
  mkdirSync(path.dirname(path.join(root, changed)), { recursive: true });
  writeFileSync(path.join(root, changed), 'export {};\n');
  const steps = ciParitySteps([changed, deleted], root);
  assert.ok(steps[0][1].includes(path.join(root, changed)));
  assert.ok(!steps[0][1].includes(path.join(root, deleted)));
  assert.ok(steps.some(([, command]) => command.includes('quality:authorization')));
  assert.ok(steps.some(([, command]) => command.includes('test:project-hooks')));
  assert.ok(steps.some(([, command]) => command.includes('quality:cached-panel-reads')));
  let calls = 0;
  const result = runTimedSteps(steps, {
    prefix: 'proof',
    log: () => {},
    spawn: () => ({ status: ++calls === 2 ? 7 : 0 }),
  });
  assert.equal(calls, 2);
  assert.equal(result.failure.status, 7);
});

test('CI consumes the shared parity steps and has no second list of those guards', () => {
  const workflow = readFileSync(
    new URL('../../.github/workflows/farmslot-quality.yml', import.meta.url),
    'utf8',
  );
  assert.match(workflow, /node scripts\/quality\/pr-ci-plan\.mjs/);
  const planner = readFileSync(new URL('./pr-ci-plan.mjs', import.meta.url), 'utf8');
  assert.match(planner, /const parity = ciParitySteps\(changed, root\)/);
  for (const name of [
    'format:check',
    'quality:authorization',
    'quality:method-matrix',
    'test:project-hooks',
  ]) {
    assert.ok(!workflow.includes(`run: yarn ${name}`), `${name} duplicated in workflow`);
  }
});

test('a mixed PR checks every changed workspace file and honours the repository ignore file', (t) => {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'ci-format-scope-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = fileURLToPath(new URL('../..', import.meta.url));
  writeFileSync(
    path.join(root, '.prettierignore'),
    readFileSync(path.join(repo, '.prettierignore'), 'utf8'),
  );
  const unformatted = 'export const  value={a:1}\n';
  const files = {
    'apps/command-center/ui/changed.ts': 'export {};\n',
    'packages/protocol/src/changed.ts': unformatted,
    'packages/agent-runtime/scripts/changed.mjs': unformatted,
    // Ignored by the repository rules: farm templates and frozen evidence keep their bytes.
    'projects/farm/templates/worker/dev.md': 'fixture',
    'docs/operations/evidence/receipt.json': '{"a":1}',
  };
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), content);
  }
  const changed = [...Object.keys(files), 'packages/protocol/src/deleted.ts'];
  const format = ciParitySteps(changed, root).find(([name]) => name === 'format')[1];
  assert.deepEqual(format, [
    'node',
    'scripts/quality/format.mjs',
    '--check',
    ...Object.keys(files).map((file) => path.join(root, file)),
  ]);
  const check = ([command, script, ...args]) =>
    spawnSync(command, [path.join(repo, script), ...args], {
      cwd: root,
      encoding: 'utf8',
      timeout: 60_000,
    });

  const failed = check(format);
  assert.equal(failed.status, 1, failed.stderr);
  const flagged = failed.stderr + failed.stdout;
  assert.match(flagged, /packages\/protocol\/src\/changed\.ts/);
  assert.match(flagged, /packages\/agent-runtime\/scripts\/changed\.mjs/);
  assert.doesNotMatch(flagged, /projects\/farm|docs\/operations\/evidence|apps\/command-center/);

  for (const file of [
    'packages/protocol/src/changed.ts',
    'packages/agent-runtime/scripts/changed.mjs',
  ])
    writeFileSync(path.join(root, file), 'export const value = { a: 1 };\n');
  const passed = check(format);
  assert.equal(passed.status, 0, passed.stderr + passed.stdout);
  assert.deepEqual(ciParitySteps(null, root)[0], ['format', ['yarn', 'format:check']]);
});

test('review and receipt guards run only for their changed scope', () => {
  const names = (files) => ciParitySteps(files, process.cwd()).map(([name]) => name);
  assert.ok(
    names(['services/gateway/src/review/review-agent.ts']).includes(
      'static review execution guard',
    ),
  );
  assert.ok(!names(['docs/readme.md']).includes('static review execution guard'));
  assert.ok(
    names(['packages/agent-runtime/scripts/worker-terminal-contract.cjs']).includes(
      'deterministic receipt guard',
    ),
  );
  assert.ok(!names(['docs/readme.md']).includes('deterministic receipt guard'));
  for (const file of [
    'services/gateway/src/server/ws-limits.ts',
    'packages/agent-runtime/src/native/conversation.ts',
    'packages/protocol/src/rpc/native-session.ts',
  ])
    assert.ok(names([file]).includes('wire budget'), file);
  assert.ok(!names(['docs/readme.md']).includes('wire budget'));
});

test('the receipt guard retains the whole declared regression family after behavior splits', () => {
  const root = fileURLToPath(new URL('../..', import.meta.url));
  const dir = 'packages/agent-runtime';
  const pkg = JSON.parse(readFileSync(path.join(root, dir, 'package.json'), 'utf8'));
  const declared = [...workspaceSuiteFiles([{ dir, test: pkg.scripts.test }], root)]
    .filter((file) => file.startsWith(`${dir}/test/deterministic-checks`))
    .sort();
  assert.ok(declared.length > 1, 'the package declares the split regression files');
  for (const changed of [
    `${dir}/scripts/worker-terminal-contract.cjs`,
    `${dir}/test/deterministic-checks.test-support.cjs`,
    `${dir}/test/git-fixtures.cjs`,
    ...declared,
  ]) {
    const guard = ciParitySteps([changed], root).find(
      ([name]) => name === 'deterministic receipt guard',
    );
    assert.ok(guard, changed);
    assert.deepEqual(testFiles({ words: guard[1], cwd: '.', test: true }, root), declared);
  }
});

test('local guards leave integration suites in their owning package jobs', () => {
  const commands = ciParitySteps(null, process.cwd()).flatMap(([, command]) => command);
  assert.ok(commands.includes('src/review/static-review-execution.test.ts'));
  for (const file of [
    'src/review/native-review-settlement.test.ts',
    'src/review/reviewed-inputs.test.ts',
    'src/tasks/deterministic-checks.test.ts',
    'src/tasks/acceptance-terminal-contract.test.ts',
    'src/tasks/writer.test.ts',
  ]) {
    assert.ok(!commands.includes(file), file);
  }
});

test('offline read analysis follows its client, protocol and tooling inputs', () => {
  const selected = (files) =>
    ciParitySteps(files, process.cwd()).some(([name]) => name === 'offline-first reads');
  assert.equal(selected(['services/gateway/src/runners/registry-safe-send.test.ts']), false);
  for (const file of [
    'apps/command-center/ui/src/view.ts',
    'apps/companion/src/view.ts',
    'packages/protocol/src/rpc/pr.ts',
    'packages/review-dispatch/src/native-worker-target.ts',
    'scripts/quality/check-cached-panel-reads.mjs',
    'scripts/quality/offline-reads-baseline.json',
    'yarn.lock',
  ]) {
    assert.equal(selected([file]), true, file);
  }
  assert.equal(selected(null), true);
});

test('view-link contract guard follows UI, desktop, companion, protocol surface and tooling inputs', () => {
  const selected = (files) =>
    ciParitySteps(files, process.cwd()).some(([name]) => name === 'view-link contract');
  assert.equal(selected(['services/gateway/src/runners/registry-safe-send.test.ts']), false);
  for (const file of [
    'apps/command-center/ui/src/components/plan/execution-plan-panel.ts',
    'apps/command-center-desktop/src/main.mjs',
    'apps/companion/src/features/native-files/use-native-file-controller.ts',
    'packages/protocol/src/surfaces/view-links.ts',
    'scripts/quality/check-view-link-contract.mjs',
  ]) {
    assert.equal(selected([file]), true, file);
  }
  assert.equal(selected(null), true);
});

test('ciParitySteps excludes symlinks from explicit prettier arguments', (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'ci-local-symlink-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(path.join(dir, 'CLAUDE.md'), '# Guide\n');
  symlinkSync('CLAUDE.md', path.join(dir, 'AGENTS.md'));
  const steps = ciParitySteps(['CLAUDE.md', 'AGENTS.md'], dir);
  assert.deepEqual(steps[0], [
    'format',
    ['node', 'scripts/quality/format.mjs', '--check', path.join(dir, 'CLAUDE.md')],
  ]);
});
