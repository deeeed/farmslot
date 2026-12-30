import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import ts from 'typescript';

import { buildDistAtomic, inputHash, workspacePackages } from '../build-dist-atomic.mjs';

import { compileCacheEnv } from './lib/compile-cache.mjs';
import { INHERIT_FARM_ENV, OPERATOR_FARM_ENV } from './lib/tsx-test-env.mjs';
import { localPreflightSteps } from './ci-local.mjs';
import {
  assignmentDiagnosticLines,
  assignments,
  BATCH_SIZE_ENV,
  batchCommand,
  batchOutcomes,
  buildArtifact,
  classifyTest,
  DEFAULT_BATCH_SIZE,
  DEFAULT_FILE_TIMEOUT_MS,
  discoverTests,
  FILE_TIMEOUT_ENV,
  finish,
  GIT_LOCATION_ENV,
  knownLeakerNotice,
  laneUnits,
  parseArgs,
  parseShard,
  partitionTests,
  resolveBatchSize,
  resolveFileTimeout,
  resolveWorkers,
  selectShard,
  SERIAL_PRAGMA,
  sharedPoolFailure,
  summaryLines,
  TEST_STATUS_ENV,
  testCommand,
  tmpdirLeakFailure,
  usesModuleMocks,
  verifyAssignment,
  watchSharedPool,
  workerLanes,
  WORKERS_ENV,
} from './run-tsx-tests.mjs';

// The runners these tests start must not queue behind real checks on this machine.
process.env.FARMSLOT_HEAVY_SLOTS = '0';

const WORKER_SHELL_KEYS = [
  'FARMSLOT_NODE_TOKEN',
  'FARMSLOT_GATEWAY_TOKEN',
  'FARMSLOT_GATEWAY_PASSWORD',
  'FARMSLOT_COPILOT_DANGEROUS_AUTOSTART',
  'FARMSLOT_COPILOT_MODEL',
  'CHOKIDAR_USEPOLLING',
  'CHOKIDAR_INTERVAL',
];
const QUALITY_DIR = path.dirname(fileURLToPath(import.meta.url));
const RUNNER_PATH = path.resolve(QUALITY_DIR, 'run-tsx-tests.mjs');
const REPO_ROOT = path.resolve(QUALITY_DIR, '..', '..');
// Every entrypoint that prints a timing summary and then exits shares the same
// truncation hazard, so the guard covers all of them, not just this runner.
const DRAIN_SAFE_ENTRYPOINTS = [
  'run-tsx-tests.mjs',
  'run-quality.mjs',
  'run-workspace-quality.mjs',
  'lib/step-timing.mjs',
];

const FILES = Array.from({ length: 10 }, (_, index) => `src/suite-${index}.test.ts`);

function partitionOf(files, workers, laneFor = () => 'parallel') {
  return partitionTests(files, { workers, classify: laneFor });
}

test('parseArgs separates flags from test roots', () => {
  assert.deepEqual(
    parseArgs(['--cwd', '.', '--tsconfig', 'tsconfig.json', '--workers', '4', 'src', 'other']),
    {
      roots: ['src', 'other'],
      cwd: '.',
      tsconfig: 'tsconfig.json',
      nodeTest: false,
      workers: '4',
      shard: undefined,
      batchSize: undefined,
      noBatch: false,
    },
  );
  assert.deepEqual(parseArgs(['--node-test', 'src']), {
    roots: ['src'],
    cwd: undefined,
    tsconfig: undefined,
    nodeTest: true,
    workers: undefined,
    shard: undefined,
    batchSize: undefined,
    noBatch: false,
  });
  assert.equal(parseArgs(['--batch-size', '4', 'src']).batchSize, '4');
  assert.equal(parseArgs(['--no-batch', 'src']).noBatch, true);
});

test('every value-taking flag rejects a missing or flag-like value', () => {
  // resolveWorkers(undefined) is indistinguishable from an omitted flag, so a bare
  // trailing --workers used to drop the run to serial while the operator believed
  // they had asked for parallelism — a silent breach of the AC5 worker contract.
  assert.throws(() => parseArgs(['src', '--workers']), /--workers requires a value/);
  assert.throws(
    () => parseArgs(['--workers', '--node-test', 'src']),
    /followed by the flag --node-test/,
    'a following flag must not be swallowed as the worker count',
  );
  // Same failure class on the other two value-taking flags: `--cwd --tsconfig x`
  // used to set cwd to the literal '--tsconfig', and a bare trailing --tsconfig
  // silently dropped the tsconfig.
  assert.throws(
    () => parseArgs(['--cwd', '--tsconfig', 'x', 'src']),
    /--cwd requires a value but was followed by the flag --tsconfig/,
  );
  assert.throws(() => parseArgs(['src', '--cwd']), /--cwd requires a value but none was given/);
  assert.throws(
    () => parseArgs(['src', '--tsconfig']),
    /--tsconfig requires a value but none was given/,
  );
  assert.throws(
    () => parseArgs(['src', '--batch-size']),
    /--batch-size requires a value but none was given/,
  );

  // The valid form is unaffected.
  assert.deepEqual(
    parseArgs(['--cwd', '.', '--tsconfig', 'tsconfig.json', '--workers', '4', 'src']),
    {
      roots: ['src'],
      cwd: '.',
      tsconfig: 'tsconfig.json',
      nodeTest: false,
      workers: '4',
      shard: undefined,
      batchSize: undefined,
      noBatch: false,
    },
  );
});

test('the CLI surfaces a missing --workers value rather than running serial', () => {
  const result = spawnSync(
    process.execPath,
    [RUNNER_PATH, '--cwd', REPO_ROOT, 'src', '--workers'],
    {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  const out = `${result.stdout ?? ''}${result.stderr ?? ''}`;
  assert.notEqual(result.status, 0, `expected a non-zero exit\n${out}`);
  assert.match(out, /--workers requires a value/);
  assert.ok(
    !/\[tsx-tests\] summary/.test(out),
    'the run must abort before executing anything, not report a serial summary',
  );
});

test('shard flags reject invalid selections before starting tests', () => {
  assert.deepEqual(parseArgs(['src', '--shard', '2/4']).shard, { index: 2, total: 4 });
  assert.throws(() => parseArgs(['src', '--shard']), /requires a value/);
  assert.throws(() => parseArgs(['--shard', '--node-test', 'src']), /followed by the flag/);
  for (const value of ['0/4', '5/4', '1/0', '-1/4', '1.5/4', '1', '1/4/2']) {
    assert.throws(() => parseShard(value), /Shard must be/);
  }
});

test('shards cover discovery exactly once while retaining the local lane rules', () => {
  const discovered = Array.from({ length: 13 }, (_, index) => `file-${index}.test.ts`);
  const shards = [1, 2, 3, 4].map((index) => selectShard(discovered, parseShard(`${index}/4`)));
  assert.deepEqual(
    shards.map((files) => files.length),
    [4, 3, 3, 3],
  );
  assert.deepEqual(shards.flat().sort(), [...discovered].sort());
  assert.equal(new Set(shards.flat()).size, discovered.length);
  assert.equal(selectShard(discovered, undefined), discovered);
  for (const files of shards) {
    const partition = partitionTests(files, {
      workers: 4,
      classify: (file) =>
        file === 'file-0.test.ts'
          ? 'module-mock'
          : file === 'file-1.test.ts'
            ? 'serial'
            : 'parallel',
    });
    assert.equal(verifyAssignment(files, partition).ok, true);
  }
});

test('worker count defaults to serial and rejects invalid values', () => {
  assert.equal(resolveWorkers(undefined, {}), 1);
  assert.equal(resolveWorkers('', {}), 1);
  assert.equal(resolveWorkers('4', {}), 4);
  assert.equal(resolveWorkers(undefined, { [WORKERS_ENV]: '3' }), 3);
  assert.equal(resolveWorkers('2', { [WORKERS_ENV]: '8' }), 2, 'the explicit flag wins over env');
  for (const bad of ['0', '-1', '2.5', 'many']) {
    assert.throws(
      () => resolveWorkers(bad, {}),
      /positive integer/,
      `expected ${bad} to be rejected`,
    );
  }
});

test('classification keys off module mocks and the serial pragma', () => {
  assert.equal(classifyTest('const x = 1;'), 'parallel');
  assert.equal(
    classifyTest("await import('../../runtime/mock-pty.test-support.js');"),
    'module-mock',
  );
  const checkSource = readFileSync(
    path.join(REPO_ROOT, 'services/gateway/src/methods/slot/check.test.ts'),
    'utf8',
  );
  assert.equal(
    classifyTest(checkSource),
    'module-mock',
    'the real PTY-isolated check suite needs module mocking',
  );
  assert.equal(
    classifyTest("import { mock } from 'node:test';\nmock.module('./a.js', {});"),
    'module-mock',
  );
  assert.equal(classifyTest(`// ${SERIAL_PRAGMA} — drives tmux\nconst x = 1;`), 'serial');
  const markedMock = `// ${SERIAL_PRAGMA}\nmock.module('./a.js', {});`;
  assert.equal(classifyTest(markedMock), 'serial', 'the serial pragma wins over module mocks');
  assert.equal(usesModuleMocks(markedMock), true, 'and the file still gets the module-mock flag');
  assert.equal(usesModuleMocks('const x = 1;'), false);
});

// The runner prints its aggregate failure list immediately before exiting. If it
// exits via process.exit(), Node tears down without flushing pending writes and
// pipe-backed stdout truncates at the pipe buffer — the exit status stays correct
// while the diagnostics a red build needs disappear. These two tests pin the
// drain-safe exit: one asserts the mechanism end-to-end over a pipe, the other
// stops process.exit() from creeping back into the module.
const LARGE_PAYLOAD_BYTES = 1_000_000;

function runDetached(source) {
  const dir = mkdtempSync(path.join(tmpdir(), 'farmslot-exit-drain-'));
  const script = path.join(dir, 'probe.mjs');
  writeFileSync(script, source);
  try {
    const result = spawnSync(process.execPath, [script], {
      encoding: 'utf8',
      // Pipe-backed stdout is the condition that triggers the truncation;
      // an inherited TTY would hide it.
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 64 * 1024 * 1024,
    });
    return { stdout: result.stdout ?? '', status: result.status };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('a failing run flushes its full output over a pipe before exiting', () => {
  const probe = `
    import { finish } from ${JSON.stringify(RUNNER_PATH)};
    process.stdout.write('x'.repeat(${LARGE_PAYLOAD_BYTES}));
    process.stdout.write('\\n[tsx-tests] failures:\\n[tsx-tests]   - src/last.test.ts exit=1\\n');
    finish(1);
  `;
  const { stdout, status } = runDetached(probe);

  assert.equal(status, 1, 'a failing run must still exit non-zero');
  assert.ok(
    stdout.length > LARGE_PAYLOAD_BYTES,
    `stdout truncated to ${stdout.length} of >${LARGE_PAYLOAD_BYTES} bytes — pending writes were dropped`,
  );
  assert.ok(
    stdout.endsWith('[tsx-tests]   - src/last.test.ts exit=1\n'),
    'the trailing failure list must survive; it is written last and is dropped first',
  );
});

test('no quality entrypoint calls process.exit()', () => {
  const offenders = [];
  for (const entry of DRAIN_SAFE_ENTRYPOINTS) {
    const source = readFileSync(path.resolve(QUALITY_DIR, entry), 'utf8');
    for (const line of source.split('\n')) {
      if (!/process\.exit\(/.test(line)) continue;
      if (line.trimStart().startsWith('*')) continue; // doc comment
      offenders.push(`${entry}: ${line.trim()}`);
    }
  }
  assert.deepEqual(
    offenders,
    [],
    'use `process.exitCode` / finish() instead — process.exit() drops buffered stdout on a pipe',
  );
});

// The shared finish() in lib/step-timing.mjs is the one mechanism all three
// entrypoints exit through, so proving drainage once here plus the source guard
// above (every entrypoint uses it, none calls process.exit) covers all of them.
// Probing each entrypoint directly would mean re-exporting finish from modules
// that have no other reason to expose it.
test('the shared finish() flushes a large summary over a pipe', () => {
  const probe = `
    import { finish } from ${JSON.stringify(path.resolve(QUALITY_DIR, 'lib/step-timing.mjs'))};
    process.stdout.write('x'.repeat(${LARGE_PAYLOAD_BYTES}));
    process.stdout.write('\\n[quality] failed step="last" status=1\\n');
    finish(1);
  `;
  const { stdout, status } = runDetached(probe);
  assert.equal(status, 1, 'a failing run must still exit non-zero');
  assert.ok(
    stdout.length > LARGE_PAYLOAD_BYTES,
    `stdout truncated to ${stdout.length} bytes — pending writes were dropped`,
  );
  assert.ok(
    stdout.endsWith('[quality] failed step="last" status=1\n'),
    'the trailing failure line must survive; it is written last and is dropped first',
  );
});

test('finish sets the exit status without ending the process', () => {
  const previous = process.exitCode;
  try {
    finish(1);
    assert.equal(process.exitCode, 1);
    finish(0);
    assert.equal(process.exitCode, 0);
  } finally {
    process.exitCode = previous;
  }
});

// Gateway runs at --workers 4, so any suite touching machine-wide or repo-wide
// state must carry the serial pragma. This inventory is the reviewed list; the
// test below fails both when a listed file loses its pragma and when a new file
// gains one without being reviewed into the list. Keep it sorted.
const GATEWAY_SERIAL_INVENTORY = [
  'src/agents/contexts.test.ts', //                   writes fixtures into the repo pool/
  'src/agents/runtime-recovery.test.ts', //           real tmux sessions + repo pool/
  'src/ci-monitor/inline-fix.test.ts', //             real template dirs under repo projects/
  'src/core/state.test.ts', //                        rewrites the root .farm-status.json
  'src/github-identity/github-identity.rpc.test.ts', // whole gateways on a private farm root
  'src/live-recipe/context.test.ts', //               writes fixtures into the repo pool/
  'src/member/member.rpc.test.ts', //                 whole gateways on a private farm root
  'src/methods/config.test.ts', //                    real dirs under repo projects/
  'src/methods/filesystem-conditional.test.ts', // isolation pragma reviewed with its fixture
  'src/methods/filesystem.test.ts', //                writes fixtures into the repo pool/
  'src/methods/run/archive-blocked-slot.test.ts', //  writes fleet state during archive fixtures
  'src/methods/run/replay-step.test.ts', //           rewrites the root .farm-status.json
  'src/methods/slot/release.test.ts', //              rewrites the root .farm-status.json
  'src/methods/terminal-attachment-target.test.ts', // writes fixtures into the repo pool/
  'src/resources/fleet-writer-publication.test.ts', // isolation pragma reviewed with its fixture
  'src/resources/native-observations-arming.test.ts', // swaps FARMSLOT_POOL_DIR per test
  'src/resources/workspace-writer-publication.test.ts', // isolation pragma reviewed with its fixture
  'src/roadmap/store.test.ts', //                     real dirs under repo projects/
  'src/run-completion/artifact-mirror.test.ts', //    real JSON under repo pool/
  // Creates and removes real project directories under the shared repo projects/.
  'src/run-engine/blind-worker-loss.test.ts',
  'src/run-engine/gate-refresh-review-policy.test.ts', // isolation pragma reviewed with its fixture
  'src/run-engine/interrupted-cancel.test.ts', //       real status-file backstop fixture
  'src/run-engine/interrupted-release.test.ts', //      real status-file backstop fixture
  'src/run-engine/monitor-transport-abort.test.ts', // isolation pragma reviewed with its fixture
  'src/run-engine/native-approval-stall.test.ts', // temporary project and pool rows in the repo
  'src/run-engine/native-context-too-large.test.ts', // temporary project and pool rows in the repo
  'src/run-engine/publish-package-refresh.test.ts', // real JSON under repo pool/
  'src/run-engine/run-monitor-artifact-notice.test.ts', // temporary project and pool rows in the repo
  'src/run-engine/run-monitor-operator.test.ts', // isolation pragma reviewed with its fixture
  'src/run-engine/runner-resume-text.test.ts', //      writes a pool row for the real sender
  'src/run-engine/runner-unavailable-continue.test.ts', // real project + pool fixtures per case
  'src/run-lifecycle/interrupted-cancel-resume.test.ts', // real status file + run store
  'src/security/principal-core.test.ts', //           fixed credential-store fixtures
  'src/tasks/writer-golden.test.ts', //               shared .sandbox task directories
  'src/tasks/writer-slot-vars.test.ts', //            shared .sandbox task directories
  'src/tasks/writer-split.test.ts', //                shared .sandbox task directories
  'src/tasks/writer.test.ts', //                      fixed-name file in templates/worker/
];

// Discovery, not just a lock. The inventory above only catches a *lost* pragma;
// four review rounds running found suites that were never listed because a
// matcher was too narrow — poolDir reached via a re-export, statusFile via an
// imported symbol, then a dynamic import, then a pool path built with
// path.join(farmslotRoot, 'pool', …) that no identifier match could see.
//
// So match the shared *location*, however the path is spelled: the named
// accessors, the status file, and any join rooted at farmslotRoot into a shared
// repo subtree. A test reaching those must carry the pragma or be listed below
// with the reason it is safe.
const SHARED_STATE_PATTERNS = [
  /\bstatusFile\b/, //                                    core/state.js accessor
  /\bpoolDir\b/, //                                       core/config.js accessor
  /\bprojectsDir\b/, //                                   core/config.js accessor
  /\.farm-status/, //                                      the status file by name
  /farmslotRoot\s*,\s*['"`](pool|projects|templates)\b/, // path.join(farmslotRoot, 'pool', …)
];

export function reachesSharedState(source) {
  return SHARED_STATE_PATTERNS.some((pattern) => pattern.test(source));
}

/** A literal path segment that stays below its parent: relative, with no '..' part. */
const staysInside = (segment) => !segment.startsWith('/') && !segment.split(/[\\/]/).includes('..');

/**
 * Whether `expression` is provably a path inside one of `directories`: one of the
 * names, `join`/`resolve` of one with literal segments that stay inside, or a
 * template `${name}/literal`. Anything else is unknown, so not contained.
 */
function containedIn(expression, directories) {
  const value = expression.trim();
  if (directories.has(value)) return true;
  const call =
    /^(?:path\.)?(?:join|resolve)\(\s*([\w$]+)\s*((?:,\s*(['"`])[^'"`$\\]*\3\s*)*),?\s*\)$/.exec(
      value,
    );
  if (call)
    return (
      directories.has(call[1]) &&
      [...call[2].matchAll(/(['"`])([^'"`$\\]*)\1/g)].every((segment) => staysInside(segment[2]))
    );
  const template = /^`\$\{([\w$]+)\}\/([^`$\\]*)`$/.exec(value);
  return Boolean(template) && directories.has(template[1]) && staysInside(template[2]);
}

/**
 * `const` names holding a private mkdtemp directory (optionally through
 * realpath), or a path provably inside one.
 */
function privateDirectories(source) {
  const declarations = [...source.matchAll(/\bconst\s+([\w$]+)\s*=\s*([^;]*);/g)];
  // The whole initializer, nothing before or after: mkdtemp of a literal prefix in the OS temp
  // directory, optionally awaited and passed through realpath.
  const fsCall = (name) => `(?:(?:fs|fsp|fs\\.promises)\\.)?${name}`;
  const make = `(?:await\\s+)?${fsCall('mkdtemp(?:Sync)?')}\\(\\s*(?:path\\.)?join\\(\\s*(?:os\\.)?tmpdir\\(\\)\\s*,\\s*(?:'[^'$\\\\/]*'|"[^"$\\\\/]*")\\s*\\)\\s*\\)`;
  const mkdtemp = new RegExp(
    `^(?:${make}|(?:await\\s+)?${fsCall('realpath(?:Sync)?')}\\(\\s*${make}\\s*\\))$`,
  );
  const names = new Set(
    declarations.filter(([, , value]) => mkdtemp.test(value.trim())).map(([, name]) => name),
  );
  for (let grew = true; grew; ) {
    grew = false;
    for (const [, name, value] of declarations) {
      if (names.has(name) || !containedIn(value, names)) continue;
      names.add(name);
      grew = true;
    }
  }
  return names;
}

/**
 * Every value `key` is given in process.env (directly or by an Object.assign
 * literal), with where. A literal that names the key in another form records an
 * unknown value, so it fails containment.
 */
function envAssignments(source, key) {
  const found = [];
  const keyRef = `process\\s*\\.\\s*env(?:\\s*\\.\\s*${key}(?![\\w$])|\\s*\\[\\s*['"]${key}['"]\\s*\\])`;
  for (const match of source.matchAll(new RegExp(`${keyRef}\\s*=(?!=)([^;]+);`, 'g')))
    found.push({ index: match.index, value: match[1] });
  // Reject compound/logical assignments (??=, ||=, &&=, +=, etc.) and delete on farm env keys:
  // envAssignments cannot prove containment after a conditional write or an invalidating delete.
  for (const match of source.matchAll(
    new RegExp(`${keyRef}\\s*(?:\\?\\?=|\\|\\|=|&&=|[+\\-*/%&|^]=|<<=|>>=|>>>=|\\*\\*=)`, 'g'),
  ))
    found.push({ index: match.index, value: '<unsupported-write>' });
  for (const match of source.matchAll(new RegExp(`\\bdelete(?:\\s+|\\s*\\(\\s*)${keyRef}`, 'g')))
    found.push({ index: match.index, value: '<deleted>' });
  for (const block of source.matchAll(
    /Object\.assign\(\s*process\.env\s*,\s*\{([\s\S]*?)\}\s*\)/g,
  )) {
    if (!new RegExp(`(?<![\\w$])${key}(?![\\w$])`).test(block[1])) continue;
    const entry = new RegExp(`^\\s*${key}\\s*:\\s*(.+?),?\\s*$`, 'm').exec(block[1]);
    found.push({ index: block.index, value: entry ? entry[1] : '<unknown>' });
  }
  return found;
}

/** Variables that decide where the suite's farm state lives. */
const FARM_ROOT_ENV = ['FARMSLOT_ROOT', TEST_STATUS_ENV];
const FARM_OVERRIDE_ENV = ['FARMSLOT_POOL_DIR', 'FARMSLOT_PROJECTS_DIR'];

/**
 * Whether a gateway suite moves FARMSLOT_ROOT and the fleet status file
 * (FARMSLOT_TEST_STATUS_FILE) into its own mkdtemp directory before it loads any
 * gateway module. The farm root decides where pool/, projects/ and templates/
 * resolve and the status file is the fleet's, so such a suite reaches only paths
 * no other lane can name, and needs no SHARED_STATE_READ_ONLY entry.
 *
 * Fails closed: a static import of a relative module runs before any statement,
 * so a suite with one does not qualify; an env write the check cannot read
 * (`process.env = …`, a computed key, Object.assign of a non-literal) does not
 * qualify; every value of the farm root, the status file and the pool/projects
 * overrides must be provably inside a mkdtemp directory; and the root and the
 * status file must be set before the first dynamic import of a relative module.
 */
/**
 * `source` with comments removed and string, template-text, and regex literal
 * contents emptied using the TypeScript parser, so division operators (including
 * after TS syntax like `total! / 2`) never hide subsequent statements.
 */
export function codeOnly(source) {
  const sf = ts.createSourceFile(
    'suite.test.ts',
    source,
    ts.ScriptTarget.Latest,
    false,
    ts.ScriptKind.TS,
  );
  const replacements = [];
  const visit = (node) => {
    if (ts.isStringLiteral(node)) {
      replacements.push([node.getStart(sf), node.getEnd(), "''"]);
      return;
    }
    if (ts.isNoSubstitutionTemplateLiteral(node)) {
      replacements.push([node.getStart(sf), node.getEnd(), '``']);
      return;
    }
    if (ts.isRegularExpressionLiteral(node)) {
      replacements.push([node.getStart(sf), node.getEnd(), '/(?:)/']);
      return;
    }
    if (ts.isTemplateHead(node)) {
      replacements.push([node.getStart(sf), node.getEnd(), '`${']);
      return;
    }
    if (ts.isTemplateMiddle(node)) {
      replacements.push([node.getStart(sf), node.getEnd(), '}${']);
      return;
    }
    if (ts.isTemplateTail(node)) {
      replacements.push([node.getStart(sf), node.getEnd(), '}`']);
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  replacements.sort((a, b) => a[0] - b[0]);
  const stripComments = (chunk) => chunk.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, ' ');
  let out = '';
  let cursor = 0;
  for (const [start, end, token] of replacements) {
    if (start < cursor) continue;
    out += stripComments(source.slice(cursor, start)) + token;
    cursor = end;
  }
  return out + stripComments(source.slice(cursor));
}

/**
 * Whether the suite reaches process.env only in shapes envAssignments reads: `process.env.X`
 * (read, write or delete), `process.env['X']`, a `...process.env` copy, or `Object.assign` of
 * an object literal onto it. An alias (`const env = process.env`, `const { env } = process`,
 * `process` passed along) or `node:process` import could write farm paths unseen.
 */
function envWritesVisible(source) {
  const code = codeOnly(source);
  if (/from\s+['"](?:node:)?process['"]|require\(\s*['"](?:node:)?process['"]/.test(source))
    return false;
  if (/\bprocess\b(?!\s*\.)|\bglobal(?:This)?\s*\[/.test(code)) return false;
  for (const match of code.matchAll(/\bprocess\s*\.\s*env\b/g)) {
    const before = code.slice(Math.max(0, match.index - 40), match.index);
    const after = code.slice(match.index + match[0].length);
    if (/^\s*(?:\.\s*[A-Za-z_$]|\[\s*'')/.test(after)) continue;
    if (/\.\.\.\s*$/.test(before)) continue;
    if (/Object\.assign\(\s*$/.test(before) && /^\s*,\s*\{/.test(after)) continue;
    return false;
  }
  return true;
}

export function isolatesFarmRoot(source) {
  if (/^import\s+(?!type\s)(?:[^;]*?\sfrom\s+)?['"]\.\.?\//m.test(source)) return false;
  if (!envWritesVisible(source)) return false;
  if (
    /process\s*\.\s*env\s*=(?!=)|process\s*\.\s*env\s*\[(?!\s*['"])|Object\.assign\(\s*process\.env\s*,(?!\s*\{)|Object\.assign\(\s*process\.env\s*,\s*\{[^}]*\.\.\./.test(
      source,
    )
  )
    return false;
  const directories = privateDirectories(source);
  if (directories.size === 0) return false;
  const firstLoad = source.search(/\bimport\(\s*['"]\.\.?\//);
  const assignments = (key) => envAssignments(source, key);
  if (
    ![...FARM_ROOT_ENV, ...FARM_OVERRIDE_ENV].every((key) =>
      assignments(key).every(({ value }) => containedIn(value, directories)),
    )
  )
    return false;
  return FARM_ROOT_ENV.every((key) =>
    assignments(key).some(({ index }) => firstLoad < 0 || index < firstLoad),
  );
}

// Justified exceptions. A suite lands here only when it cannot collide with a
// parallel lane; "it happens to pass today" is not a reason. Note the asymmetry
// with the serial inventory: mkdtemp names are unique per call, so two lanes
// cannot target the same path — but a FIXED-name write through any of the
// accessors above must be serial, which is why the guard matches the accessor
// rather than the write.
const SHARED_STATE_READ_ONLY = {
  'src/fleet/node-link-inline-grant.test.ts':
    'pool, projects, runs, home and status are private mkdtemp paths set before gateway imports',
  'src/methods/slot/fixture-push.test.ts':
    'pool, projects, runs, home and status are private mkdtemp paths set before gateway imports; the real root only supplies the installer script',
  'src/projects/repo-root.test.ts': 'asserts resolved paths only; never writes',
  'src/runtime/session-usage-script.test.ts': 'declares its own temp poolDir under a mkdtemp root',
  'src/methods/run/blocked-worker-resume.test.ts':
    'writes only the isolated per-file fleet status supplied by the test runner',
  'src/copilot-runtime/bootstrap-brief.test.ts':
    'exercises pure in-memory buildCopilotBootstrapBrief only; never reads or writes shared status or pool',
  'src/core/cleanup-scope.test.ts': 'sets a private mkdtemp status path before state imports',
  'src/fleet/project-integration-maturity.test.ts':
    'reads project configs from private mkdtemp directories and read-only farmslot-farm pack; never writes shared status or pool',
  'src/fleet/stale-publication.test.ts':
    'writes only the private status path supplied per file by the runner',
  'src/fleet/status-bindings.test.ts': 'uses a private mkdtemp farm root and status path',
  'src/core/state-read-cache.test.ts': 'sets a private mkdtemp status path before state imports',
  'src/fleet/status-commit-race.test.ts': 'uses a private mkdtemp farm root and status path',
  'src/methods/gateway-doctor.test.ts':
    'reads project configs only from private mkdtemp directories; never writes shared status or pool',
  'src/methods/native-catalog-targets.test.ts':
    'mocks core config and fleet state; poolDir is an inert fixture value',
  'src/methods/run/extend-review-budget.test.ts':
    'uses per-file fleet status and unique run identifiers',
  'src/methods/run/replay-signal-preservation.test.ts':
    'selects a private mkdtemp status path before imports',
  'src/methods/runner-models-pi-cli.test.ts':
    'redirects pool and projects to a private mkdtemp farm root',
  'src/methods/slot/check-active.test.ts':
    'sets a private mkdtemp status path before state imports',
  'src/methods/slot/manual-reservation.test.ts':
    'sets a private mkdtemp status path before state imports',
  'src/node-support/remote-command-bundle-cache.test.ts':
    'redirects pool and farm home to a private mkdtemp root',
  'src/run-lifecycle/idle-devserver-service.test.ts':
    'mocks state; real-state cases use the private per-file status path',
  'src/run-lifecycle/validation-run-commits.test.ts':
    'uses private Git fixtures and the per-file fleet status path',
  'src/runners/native/worker-launch.test.ts':
    'creates each pool fixture below its own mkdtemp task home',
  'src/security/person-sessions.test.ts':
    'selects a private mkdtemp farm root before state imports',
  'src/tasks/writer-handoff-owner.test.ts':
    'redirects all farm paths and status to a private mkdtemp root',
};

test('each executed test receives an isolated fleet status file', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'farmslot-status-env-'));
  const probe = path.join(dir, 'status-env.test.ts');
  writeFileSync(
    probe,
    `
      import assert from 'node:assert/strict';
      import { readFileSync } from 'node:fs';
      const statusFile = process.env.${TEST_STATUS_ENV};
      assert.ok(statusFile);
      assert.notEqual(statusFile, process.env.LIVE_STATUS_FILE);
      assert.equal(readFileSync(statusFile, 'utf8'), '{"slots":[]}\\n');
    `,
  );
  try {
    const result = spawnSync(process.execPath, [RUNNER_PATH, '--cwd', REPO_ROOT, probe], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      env: {
        ...process.env,
        LIVE_STATUS_FILE: path.join(REPO_ROOT, '.farm-status.json'),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    assert.equal(result.status, 0, `${result.stdout ?? ''}${result.stderr ?? ''}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the gateway serial lane matches its reviewed inventory', () => {
  const gatewaySrc = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    '../../services/gateway/src',
  );
  const marked = discoverTests(['.'], gatewaySrc)
    .filter((file) => readFileSync(file, 'utf8').includes(SERIAL_PRAGMA))
    .map((file) => `src/${path.relative(gatewaySrc, file).split(path.sep).join('/')}`)
    .sort();
  assert.deepEqual(
    marked,
    GATEWAY_SERIAL_INVENTORY,
    'gateway serial pragmas drifted from the reviewed inventory — a suite that mutates shared ' +
      'state must be listed here and carry the pragma, or parallel lanes can corrupt it',
  );
});

test('the shared-state matcher sees pool paths built from farmslotRoot', () => {
  // Regression for rev7: both omitted suites built the pool path this way, and an
  // identifier-only matcher (statusFile|poolDir) scored them clean.
  const viaFarmslotRoot = "const poolFile = path.join(farmslotRoot, 'pool', `${testId}.json`);";
  assert.equal(reachesSharedState(viaFarmslotRoot), true, 'missed path.join(farmslotRoot, "pool")');
  assert.equal(
    reachesSharedState(
      "await rm(path.join(farmslotRoot, 'projects', project), { recursive: true }));",
    ),
    true,
    'missed a shared repo projects/ path',
  );
  assert.equal(
    reachesSharedState("const workerDir = path.join(farmslotRoot, 'templates', 'worker');"),
    true,
    'missed a shared repo templates/ path',
  );

  // The earlier identifier and literal shapes must keep matching.
  assert.equal(reachesSharedState("import { poolDir } from '../core/config.js';"), true);
  assert.equal(
    reachesSharedState("const { statusFile } = await import('../../core/state.js');"),
    true,
  );
  assert.equal(reachesSharedState("await readFile('.farm-status.json');"), true);

  // A temp-dir pool must NOT trip the guard, or every fixture becomes serial.
  assert.equal(
    reachesSharedState("const dir = path.join(tmpdir(), 'pool');"),
    false,
    'temp-dir pools are isolated and must stay on parallel lanes',
  );
  assert.equal(reachesSharedState('const x = 1;'), false);
});

test('a suite that moves its farm root and status file into mkdtemp first needs no allowlist entry', () => {
  const isolated = [
    "import path from 'node:path';",
    "import { mkdtemp } from 'node:fs/promises';",
    "import type { Run } from '../runs/types.js';",
    "const root = await mkdtemp(path.join(os.tmpdir(), 'fixture-'));",
    'const statusPath = path.join(root, "status.json");',
    'Object.assign(process.env, {',
    '  FARMSLOT_ROOT: root,',
    '  FARMSLOT_TEST_STATUS_FILE: statusPath,',
    '});',
    "const state = await import('../core/state.js');",
    'await writeFile(state.statusFile, "{}");',
  ].join('\n');
  assert.equal(reachesSharedState(isolated), true);
  assert.equal(isolatesFarmRoot(isolated), true, 'Object.assign form');
  const direct = [
    "const dir = realpathSync(mkdtempSync(join(tmpdir(), 'fixture-')));",
    'process.env.FARMSLOT_ROOT = dir;',
    "process.env.FARMSLOT_TEST_STATUS_FILE = join(dir, 'status.json');",
    "const { statusFile } = await import('../core/state.js');",
  ].join('\n');
  assert.equal(isolatesFarmRoot(direct), true, 'process.env assignment form');
  const overrides = [
    "const root = realpathSync(mkdtempSync(join(tmpdir(), 'fixture-')));",
    "const pool = join(root, 'pool');",
    'Object.assign(process.env, {',
    '  FARMSLOT_ROOT: root,',
    "  FARMSLOT_TEST_STATUS_FILE: join(root, 'status.json'),",
    '  FARMSLOT_POOL_DIR: pool,',
    '  FARMSLOT_PROJECTS_DIR: `${root}/projects`,',
    '});',
    "const { statusFile } = await import('../core/state.js');",
  ].join('\n');
  assert.equal(isolatesFarmRoot(overrides), true, 'private pool and projects overrides');
});

test('the mkdtemp isolation check refuses every way a suite can still reach shared state', () => {
  const setup = (root, status) => [
    "const root = await mkdtemp(path.join(os.tmpdir(), 'fixture-'));",
    `process.env.FARMSLOT_ROOT = ${root};`,
    `process.env.FARMSLOT_TEST_STATUS_FILE = ${status};`,
  ];
  const load = "const state = await import('../core/state.js');";
  const cases = {
    'a static gateway import runs before the redirect': [
      "import { statusFile } from '../core/state.js';",
      ...setup('root', "path.join(root, 'status.json')"),
    ],
    'a static side-effect import runs before the redirect': [
      "import '../runtime/mock-pty.test-support.js';",
      ...setup('root', "path.join(root, 'status.json')"),
      load,
    ],
    'the redirect comes after the first gateway import': [
      "const root = await mkdtemp(path.join(os.tmpdir(), 'fixture-'));",
      load,
      'process.env.FARMSLOT_ROOT = root;',
      "process.env.FARMSLOT_TEST_STATUS_FILE = path.join(root, 'status.json');",
    ],
    'the status file stays shared': [
      "const root = await mkdtemp(path.join(os.tmpdir(), 'fixture-'));",
      'process.env.FARMSLOT_ROOT = root;',
      load,
    ],
    'the farm root stays shared': [
      "const root = await mkdtemp(path.join(os.tmpdir(), 'fixture-'));",
      "process.env.FARMSLOT_TEST_STATUS_FILE = path.join(root, 'status.json');",
      load,
    ],
    'the root is a fixed path, not a mkdtemp directory': [
      "const root = path.join(os.tmpdir(), 'fixed-farm');",
      'process.env.FARMSLOT_ROOT = root;',
      "process.env.FARMSLOT_TEST_STATUS_FILE = path.join(root, 'status.json');",
      load,
    ],
    'the status file climbs out of the mkdtemp directory in place': [
      "const root = await mkdtemp(path.join(os.tmpdir(), 'fixture-'));",
      'process.env.FARMSLOT_ROOT = root;',
      "process.env.FARMSLOT_TEST_STATUS_FILE = path.resolve(root, '..', '.farm-status.json');",
      load,
    ],
    'an absolute segment leaves the mkdtemp directory': [
      ...setup('root', "path.resolve(root, '/repo/.farm-status.json')"),
      load,
    ],
    'the status path is an expression the check cannot follow': [
      ...setup('root', 'statusPathFor(root)'),
      load,
    ],
    'the pool directory is overridden with a shared path': [
      "const root = await mkdtemp(path.join(os.tmpdir(), 'fixture-'));",
      'Object.assign(process.env, {',
      '  FARMSLOT_ROOT: root,',
      "  FARMSLOT_TEST_STATUS_FILE: path.join(root, 'status.json'),",
      "  FARMSLOT_POOL_DIR: path.join(repoRoot, 'pool'),",
      '});',
      load,
    ],
    'the projects directory is overridden after the redirect': [
      ...setup('root', "path.join(root, 'status.json')"),
      "process.env.FARMSLOT_PROJECTS_DIR = '/repo/projects';",
      load,
    ],
    'farm paths come from an object the check cannot read': [
      ...setup('root', "path.join(root, 'status.json')"),
      'Object.assign(process.env, overrides);',
      load,
    ],
    'the pool directory is written through an alias of process.env': [
      ...setup('root', "path.join(root, 'status.json')"),
      'const env = process.env;',
      'env.FARMSLOT_POOL_DIR = sharedPool;',
      load,
    ],
    'the pool directory is written through a destructured env': [
      ...setup('root', "path.join(root, 'status.json')"),
      'const { env } = process;',
      'env.FARMSLOT_POOL_DIR = sharedPool;',
      load,
    ],
    'env comes from node:process': [
      "import { env } from 'node:process';",
      ...setup('root', "path.join(root, 'status.json')"),
      'env.FARMSLOT_POOL_DIR = sharedPool;',
      load,
    ],
    'the mkdtemp initializer continues past the call': [
      "const root = mkdtempSync(path.join(os.tmpdir(), 'fixture-')) + '/../shared';",
      'process.env.FARMSLOT_ROOT = root;',
      "process.env.FARMSLOT_TEST_STATUS_FILE = path.join(root, 'status.json');",
      load,
    ],
    'the mkdtemp prefix is not in the OS temp directory': [
      "const root = mkdtempSync(path.join(repoRoot, 'pool', 'fixture-'));",
      'process.env.FARMSLOT_ROOT = root;',
      "process.env.FARMSLOT_TEST_STATUS_FILE = path.join(root, 'status.json');",
      load,
    ],
    'the root climbs out of the mkdtemp directory': [
      "const tmp = await mkdtemp(path.join(os.tmpdir(), 'fixture-'));",
      "const repo = path.resolve(tmp, '..', '..');",
      'process.env.FARMSLOT_ROOT = repo;',
      "process.env.FARMSLOT_TEST_STATUS_FILE = path.join(repo, '.farm-status.json');",
      load,
    ],
    'the pool directory is conditionally assigned with ??=': [
      ...setup('root', "path.join(root, 'status.json')"),
      'process.env.FARMSLOT_POOL_DIR ??= sharedPool;',
      load,
    ],
    'the pool directory is conditionally assigned with ||=': [
      ...setup('root', "path.join(root, 'status.json')"),
      "process.env['FARMSLOT_POOL_DIR'] ||= sharedPool;",
      load,
    ],
    'the farm root is deleted before the first gateway import': [
      ...setup('root', "path.join(root, 'status.json')"),
      'delete process.env.FARMSLOT_ROOT;',
      load,
    ],
    'the status file env is deleted via bracket access': [
      ...setup('root', "path.join(root, 'status.json')"),
      "delete process.env['FARMSLOT_TEST_STATUS_FILE'];",
      load,
    ],
    'the farm root is deleted through parentheses': [
      ...setup('root', "path.join(root, 'status.json')"),
      'delete (process.env.FARMSLOT_ROOT);',
      load,
    ],
    'the pool directory is written with whitespace before the dot': [
      ...setup('root', "path.join(root, 'status.json')"),
      'process.env\n  .FARMSLOT_POOL_DIR = sharedPool;',
      load,
    ],
    'division operators must not hide a process alias between two slashes': [
      ...setup('root', "path.join(root, 'status.json')"),
      'const a = total / 2; const { env } = process; const b = count / 3;',
      'env.FARMSLOT_POOL_DIR = sharedPool;',
      load,
    ],
    'division on process itself stays visible': [
      ...setup('root', "path.join(root, 'status.json')"),
      'const ratio = (total + 1) / process / 2;',
      load,
    ],
    'a property named like a keyword followed by division must not start a regex': [
      ...setup('root', "path.join(root, 'status.json')"),
      'const a = obj.return / 2; const { env } = process; const b = count / 3;',
      load,
    ],
    'postfix increment followed by division must not start a regex': [
      ...setup('root', "path.join(root, 'status.json')"),
      'const a = x++ / 2; const { env } = process; const b = count / 3;',
      load,
    ],
    'TypeScript non-null assertion followed by division must not start a regex': [
      ...setup('root', "path.join(root, 'status.json')"),
      'const a = total! / 2; const { env } = process; const b = count / 3;',
      load,
    ],
    'a URL inside a template literal must not comment out a process alias': [
      ...setup('root', "path.join(root, 'status.json')"),
      'const url = `http://example.com`; const { env } = process;',
      load,
    ],
    'a template interpolation still exposes a bare process reference': [
      ...setup('root', "path.join(root, 'status.json')"),
      'const label = `proc=${process}`;',
      load,
    ],
    'a regex literal in process.env bracket access is rejected': [
      ...setup('root', "path.join(root, 'status.json')"),
      'process.env[/FARMSLOT_ROOT/] = sharedPool;',
      load,
    ],
  };
  for (const [reason, lines] of Object.entries(cases)) {
    const source = [...lines, 'await writeFile(state.statusFile, "{}");'].join('\n');
    assert.equal(reachesSharedState(source), true, reason);
    assert.equal(isolatesFarmRoot(source), false, reason);
  }
});

test('regex literals containing process text do not trip the mkdtemp isolation guard', () => {
  const isolated = [
    "const root = await mkdtemp(path.join(os.tmpdir(), 'fixture-'));",
    'process.env.FARMSLOT_ROOT = root;',
    "process.env.FARMSLOT_TEST_STATUS_FILE = path.join(root, 'status.json');",
    "const state = await import('../core/state.js');",
    'await writeFile(state.statusFile, "{}");',
    'assert.match(reason, /Lost slot q-1: Node commands on q-1 have not closed out: process\\.exec cmd-1/);',
    'assert.match(other, /foo[/]process\\.exec/i);',
    'const check = () => /process\\b/;',
    'const ratio = count / 2;',
  ].join('\n');
  assert.equal(reachesSharedState(isolated), true);
  assert.equal(isolatesFarmRoot(isolated), true);
  assert.equal(codeOnly('const r = /process\\.exec/g;'), 'const r = /(?:)/;');
  assert.equal(
    codeOnly('const a = x / 2; const { env } = process; const b = y / 3;'),
    'const a = x / 2; const { env } = process; const b = y / 3;',
  );
});

test('every gateway suite that can reach shared state is serial or justified', () => {
  const gatewaySrc = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    '../../services/gateway/src',
  );
  const unguarded = [];
  for (const file of discoverTests(['.'], gatewaySrc)) {
    const source = readFileSync(file, 'utf8');
    if (!reachesSharedState(source)) continue;
    const rel = `src/${path.relative(gatewaySrc, file).split(path.sep).join('/')}`;
    if (source.includes(SERIAL_PRAGMA)) continue;
    if (rel in SHARED_STATE_READ_ONLY) continue;
    if (isolatesFarmRoot(source)) continue;
    unguarded.push(rel);
  }
  assert.deepEqual(
    unguarded,
    [],
    'these gateway suites touch the shared .farm-status.json or repo pool/ but run on parallel ' +
      'lanes — add the @farmslot:serial pragma, set FARMSLOT_ROOT and FARMSLOT_TEST_STATUS_FILE ' +
      'to a private mkdtemp directory before any gateway import, or record why they are ' +
      'read-only in SHARED_STATE_READ_ONLY',
  );
});

test('the shared-state read-only allowlist stays honest', () => {
  const gatewaySrc = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    '../../services/gateway/src',
  );
  for (const [rel, reason] of Object.entries(SHARED_STATE_READ_ONLY)) {
    const source = readFileSync(path.join(gatewaySrc, rel.replace(/^src\//, '')), 'utf8');
    assert.ok(
      reachesSharedState(source),
      `${rel} no longer touches shared state — drop it from the allowlist`,
    );
    assert.ok(
      !isolatesFarmRoot(source),
      `${rel} isolates its farm root and status file, which the guard sees — drop it from the allowlist`,
    );
    assert.ok(reason.length > 0, `${rel} needs a reason`);
  }
});

test('assignment verification compares the discovered set, not a self-derived count', () => {
  const partition = partitionOf(FILES, 4);
  const healthy = verifyAssignment(FILES, partition);
  assert.equal(healthy.ok, true);
  assert.equal(healthy.discoveredCount, 10);
  assert.equal(healthy.assignedUniqueCount, 10);
  assert.deepEqual([healthy.missing, healthy.duplicate, healthy.unexpected], [[], [], []]);
});

test('a partition that drops a file is rejected', () => {
  const partition = partitionOf(FILES, 4);
  partition.parallel[2].pop();
  const check = verifyAssignment(FILES, partition);
  assert.equal(check.ok, false);
  assert.deepEqual(check.missing, ['src/suite-6.test.ts']);
  assert.equal(check.assignedUniqueCount, 9);
  assert.equal(check.discoveredCount, 10, 'discovered must stay independent of the partition');
});

test('a partition that duplicates a file across lanes is rejected', () => {
  const partition = partitionOf(FILES, 4);
  partition.serial.push(partition.parallel[0][0]);
  const check = verifyAssignment(FILES, partition);
  assert.equal(check.ok, false);
  assert.deepEqual(check.duplicate, ['src/suite-0.test.ts']);
  assert.equal(check.assignedCount, 11, 'total assignments exceed the discovered set');
  assert.equal(check.assignedUniqueCount, 10);
});

test('a partition containing a file that was never discovered is rejected', () => {
  const partition = partitionOf(FILES, 4);
  partition.parallel[1].push('src/ghost.test.ts');
  const check = verifyAssignment(FILES, partition);
  assert.equal(check.ok, false);
  assert.deepEqual(check.unexpected, ['src/ghost.test.ts']);
});

test('the assignment diagnostic names every offending file', () => {
  const partition = partitionOf(FILES, 4);
  partition.parallel[2].pop();
  partition.serial.push(partition.parallel[0][0]);
  const lines = assignmentDiagnosticLines(verifyAssignment(FILES, partition));
  assert.equal(
    lines[0],
    '[tsx-tests] assignment check FAILED discovered=10 assigned=10 assigned_unique=9' +
      ' missing=1 duplicate=1 unexpected=0',
  );
  assert.ok(lines.includes('[tsx-tests]   missing: src/suite-6.test.ts'));
  assert.ok(lines.includes('[tsx-tests]   duplicate: src/suite-0.test.ts'));
});

test('every discovered file is assigned exactly once', () => {
  for (const workers of [1, 2, 3, 4, 16]) {
    const partition = partitionOf(FILES, workers, (file) =>
      file.endsWith('3.test.ts')
        ? 'serial'
        : file.endsWith('7.test.ts')
          ? 'module-mock'
          : 'parallel',
    );
    const assigned = assignments(partition).map((entry) => entry.file);
    assert.equal(assigned.length, FILES.length, `workers=${workers} lost or duplicated files`);
    assert.deepEqual(new Set(assigned).size, FILES.length, `workers=${workers} duplicated a file`);
    assert.deepEqual([...assigned].sort(), [...FILES].sort(), `workers=${workers} changed the set`);
  }
});

test('partitioning is deterministic for the same inputs', () => {
  assert.deepEqual(partitionOf(FILES, 4), partitionOf(FILES, 4));
  assert.deepEqual(partitionOf(FILES, 4).parallel, [
    ['src/suite-0.test.ts', 'src/suite-4.test.ts', 'src/suite-8.test.ts'],
    ['src/suite-1.test.ts', 'src/suite-5.test.ts', 'src/suite-9.test.ts'],
    ['src/suite-2.test.ts', 'src/suite-6.test.ts'],
    ['src/suite-3.test.ts', 'src/suite-7.test.ts'],
  ]);
});

test('unsafe shared-fixture suites stay off the parallel lanes', () => {
  const partition = partitionOf(FILES, 4, (file) =>
    file === 'src/suite-2.test.ts' || file === 'src/suite-5.test.ts' ? 'serial' : 'parallel',
  );
  assert.deepEqual(partition.serial, ['src/suite-2.test.ts', 'src/suite-5.test.ts']);
  for (const lane of partition.parallel) {
    assert.ok(!lane.includes('src/suite-2.test.ts'));
    assert.ok(!lane.includes('src/suite-5.test.ts'));
  }
  assert.deepEqual(
    assignments(partition)
      .filter((entry) => entry.lane === 'serial')
      .map((entry) => entry.worker),
    [null, null],
    'serial files are not bound to a worker lane',
  );
});

test('--node-test routes every file through the module-mock lane', () => {
  const partition = partitionTests(FILES, {
    workers: 4,
    nodeTest: true,
    classify: () => {
      throw new Error('classify must not be consulted in --node-test mode');
    },
  });
  assert.deepEqual(partition.moduleMock, FILES);
  assert.deepEqual(partition.serial, []);
  assert.deepEqual(partition.parallel.flat(), []);
});

test('a single worker keeps everything on one lane', () => {
  const partition = partitionOf(FILES, 1);
  assert.equal(partition.parallel.length, 1);
  assert.deepEqual(partition.parallel[0], FILES);
});

test('discovery finds .test.ts files recursively and skips build output', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'farmslot-tsx-discovery-'));
  try {
    mkdirSync(path.join(root, 'src/nested'), { recursive: true });
    mkdirSync(path.join(root, 'src/node_modules'), { recursive: true });
    mkdirSync(path.join(root, 'src/dist'), { recursive: true });
    writeFileSync(path.join(root, 'src/a.test.ts'), '');
    writeFileSync(path.join(root, 'src/a.ts'), '');
    writeFileSync(path.join(root, 'src/nested/b.test.ts'), '');
    writeFileSync(path.join(root, 'src/node_modules/c.test.ts'), '');
    writeFileSync(path.join(root, 'src/dist/d.test.ts'), '');

    const found = discoverTests(['src'], root).map((file) => path.relative(root, file));
    assert.deepEqual(found, ['src/a.test.ts', 'src/nested/b.test.ts']);

    const deduped = discoverTests(['src', 'src/a.test.ts'], root);
    assert.equal(deduped.length, 2, 'overlapping roots must not double-assign a file');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

const REPORT_FILES = ['src/a.test.ts', 'src/b.test.ts', 'src/c.test.ts'];

function report(overrides = {}) {
  const partition = partitionOf(REPORT_FILES, 2);
  const records = [
    { file: 'src/a.test.ts', label: 'src/a.test.ts', ms: 4000, status: 0 },
    { file: 'src/c.test.ts', label: 'src/c.test.ts', ms: 500, status: 0 },
    { file: 'src/b.test.ts', label: 'src/b.test.ts', ms: 1200, status: 1 },
  ];
  return {
    workspace: 'gateway',
    workers: 2,
    discovered: REPORT_FILES,
    partition,
    records,
    failures: records.filter((record) => record.status !== 0),
    totalMs: 5700,
    toLabel: (file) => file,
    ...overrides,
  };
}

test('the summary reports the worker contract, complete assignment, and totals', () => {
  const lines = summaryLines(report());
  assert.equal(
    lines[0],
    '\n[tsx-tests] summary workspace="gateway" workers=2 discovered=3 assigned=3' +
      ' module_mock=0 serial=0 parallel=3 failed=1 total_ms=5700 total=5.7s',
  );
  assert.ok(lines.includes('[tsx-tests]   1. src/a.test.ts ms=4000 (4.0s)'));
});

test('failures are aggregated rather than reported one at a time', () => {
  const failing = report();
  failing.records[1].status = 2;
  failing.failures = failing.records.filter((record) => record.status !== 0);

  const lines = summaryLines(failing);
  assert.ok(lines[0].includes('failed=2'));
  assert.deepEqual(lines.slice(lines.indexOf('[tsx-tests] failures:') + 1), [
    '[tsx-tests]   - src/c.test.ts exit=2',
    '[tsx-tests]   - src/b.test.ts exit=1',
  ]);
});

// The summary-rendering test above builds finished records by hand, so it stays
// green even if the runner stopped at the first failing file. This one drives the
// real runner end to end: two failing files with a passing file sorted AFTER them,
// so a fail-fast runner could not produce the passing file's marker or the second
// failure. Deliberately slower than the rest of this suite — it spawns real
// `node --import tsx` processes — because that is the only way to prove the execution
// contract rather than the reporting of it.
// The module-mock lane used to batch every file into one
// `node --import tsx --experimental-test-module-mocks --test <files...>` process.
// Those files call test() at top level, so under --test node reported
// "run() is being called recursively within a test file. skipping running files.",
// executed nothing, and exited 0 — seven suites reported green for months while
// three of them could not even be imported. These tests pin the command shape and
// prove a skipped file cannot present as green.
test('module-mock files run one per process and never under --test', () => {
  const cmd = testCommand('/repo/src/a.test.ts', { cwd: '/repo', moduleMock: true });
  assert.deepEqual(cmd, [
    'exec',
    'node',
    '--import',
    'tsx',
    '--experimental-test-module-mocks',
    'src/a.test.ts',
  ]);
  assert.ok(!cmd.includes('--test'), '--test makes node skip the file and still exit 0');
  assert.equal(
    cmd.filter((part) => part.endsWith('.test.ts')).length,
    1,
    'exactly one file per process — a shared process is what allowed the silent skip',
  );

  // Both lanes use the workspace loader, so no global tsx binary is needed.
  assert.deepEqual(
    testCommand('/repo/src/b.test.ts', { cwd: '/repo', tsconfig: 'tsconfig.json' }),
    ['exec', 'node', '--import', 'tsx', 'src/b.test.ts'],
  );
});

test('module-mock files share the parallel workers, filling them from the last one', () => {
  const files = [
    'src/a.test.ts',
    'src/b.test.ts',
    'src/m1.test.ts',
    'src/m2.test.ts',
    'src/m3.test.ts',
  ];
  const partition = partitionTests(files, {
    workers: 2,
    classify: (file) => (file.includes('/m') ? 'module-mock' : 'parallel'),
  });
  // Parallel files fill from the first worker, module-mock files from the last.
  assert.deepEqual(workerLanes(partition), [
    [
      { file: 'src/m2.test.ts', moduleMock: true },
      { file: 'src/a.test.ts', moduleMock: false },
    ],
    [
      { file: 'src/m1.test.ts', moduleMock: true },
      { file: 'src/m3.test.ts', moduleMock: true },
      { file: 'src/b.test.ts', moduleMock: false },
    ],
  ]);
  assert.deepEqual(
    assignments(partition)
      .filter((entry) => entry.lane === 'module-mock')
      .map((entry) => [entry.file, entry.worker]),
    [
      ['src/m1.test.ts', 1],
      ['src/m2.test.ts', 0],
      ['src/m3.test.ts', 1],
    ],
  );
  // --node-test files keep their own one-at-a-time lane, off the workers.
  const nodeTest = partitionTests(files, {
    workers: 2,
    nodeTest: true,
    classify: () => 'parallel',
  });
  assert.deepEqual(workerLanes(nodeTest), [[], []]);
  assert.ok(assignments(nodeTest).every((entry) => entry.worker === null));
});

test('a module-mock file runs at the same time as a parallel file', () => {
  const fixtureDir = path.join(REPO_ROOT, 'temp', `tsx-runner-mm-overlap-${process.pid}`);
  const meet = path.join(fixtureDir, 'meet');
  mkdirSync(meet, { recursive: true });
  // Each file marks that it started, then waits for the other's mark. Both pass only
  // if they overlap; a module-mock file run on its own first never sees the other.
  const file = (self, other, mocks) =>
    [
      "import { existsSync, writeFileSync } from 'node:fs';",
      "import { mock, test } from 'node:test';",
      ...(mocks
        ? ["mock.module('node:os', { namedExports: { hostname: () => 'fixture-host' } });"]
        : []),
      `test('${self} overlaps ${other}', async () => {`,
      `  writeFileSync(${JSON.stringify(path.join(meet, self))}, '');`,
      '  const until = Date.now() + 30_000;',
      `  while (!existsSync(${JSON.stringify(path.join(meet, other))})) {`,
      `    if (Date.now() > until) throw new Error('${self} never overlapped ${other}');`,
      '    await new Promise((resolve) => setTimeout(resolve, 20));',
      '  }',
      '});',
    ].join('\n') + '\n';
  writeFileSync(path.join(fixtureDir, 'mm.test.ts'), file('mm', 'plain', true));
  writeFileSync(path.join(fixtureDir, 'plain.test.ts'), file('plain', 'mm', false));
  try {
    const result = spawnSync(
      process.execPath,
      [RUNNER_PATH, '--cwd', REPO_ROOT, '--workers', '2', path.relative(REPO_ROOT, fixtureDir)],
      { cwd: REPO_ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 60_000 },
    );
    const out = `${result.stdout ?? ''}${result.stderr ?? ''}`;
    assert.match(out, /module_mock=1 serial=0 parallel=1/, out);
    assert.equal(result.status, 0, out);
  } finally {
    rmSync(fixtureDir, { recursive: true, force: true });
  }
});

test('a serial file that uses module mocks runs alone, before the workers, with the mock flag', () => {
  const fixtureDir = path.join(REPO_ROOT, 'temp', `tsx-runner-serial-mock-${process.pid}`);
  const done = path.join(fixtureDir, 'serial.done');
  mkdirSync(fixtureDir, { recursive: true });
  writeFileSync(
    path.join(fixtureDir, 'serial-mock.test.ts'),
    [
      `// ${SERIAL_PRAGMA}`,
      "import { writeFileSync } from 'node:fs';",
      "import { mock, test } from 'node:test';",
      // Throws unless the runner passes --experimental-test-module-mocks.
      "mock.module('node:os', { namedExports: { hostname: () => 'fixture-host' } });",
      "test('marked serial suite', async () => {",
      '  await new Promise((resolve) => setTimeout(resolve, 200));',
      `  writeFileSync(${JSON.stringify(done)}, '');`,
      '});',
    ].join('\n') + '\n',
  );
  // On a worker it would start alongside the serial file, before that file is done.
  writeFileSync(
    path.join(fixtureDir, 'plain.test.ts'),
    [
      "import assert from 'node:assert/strict';",
      "import { existsSync } from 'node:fs';",
      "import { test } from 'node:test';",
      "test('starts after the serial lane', () => {",
      `  assert.ok(existsSync(${JSON.stringify(done)}), 'the serial file finished first');`,
      '});',
    ].join('\n') + '\n',
  );
  try {
    const result = spawnSync(
      process.execPath,
      [RUNNER_PATH, '--cwd', REPO_ROOT, '--workers', '2', path.relative(REPO_ROOT, fixtureDir)],
      { cwd: REPO_ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 60_000 },
    );
    const out = `${result.stdout ?? ''}${result.stderr ?? ''}`;
    assert.match(out, /module_mock=0 serial=1 parallel=1/, out);
    assert.equal(result.status, 0, out);
  } finally {
    rmSync(fixtureDir, { recursive: true, force: true });
  }
});

test('each test file gets its own tmux sandbox, removed when it ends', () => {
  const fixtureDir = path.join(REPO_ROOT, 'temp', `tsx-runner-tmux-sandbox-${process.pid}`);
  mkdirSync(fixtureDir, { recursive: true });
  const record = (name) =>
    [
      "import { writeFileSync } from 'node:fs';",
      "import { test } from 'node:test';",
      `test('${name} records its sandbox', () => {`,
      `  writeFileSync(${JSON.stringify(path.join(fixtureDir, `${name}.sandbox`))}, process.env.FARMSLOT_TMUX_SANDBOX ?? '');`,
      '});',
    ].join('\n') + '\n';
  writeFileSync(path.join(fixtureDir, 'a.test.ts'), record('a'));
  writeFileSync(path.join(fixtureDir, 'b.test.ts'), record('b'));
  try {
    const result = spawnSync(
      process.execPath,
      [RUNNER_PATH, '--cwd', REPO_ROOT, '--workers', '2', path.relative(REPO_ROOT, fixtureDir)],
      { cwd: REPO_ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 60_000 },
    );
    const out = `${result.stdout ?? ''}${result.stderr ?? ''}`;
    assert.equal(result.status, 0, out);
    const sockets = ['a', 'b'].map((name) =>
      readFileSync(path.join(fixtureDir, `${name}.sandbox`), 'utf8'),
    );
    assert.ok(sockets.every(Boolean), `every file gets a sandbox socket: ${sockets}`);
    assert.notEqual(sockets[0], sockets[1], 'files never share a tmux server');
    for (const socket of sockets)
      assert.equal(existsSync(path.dirname(path.dirname(socket))), false, `${socket} is removed`);
  } finally {
    rmSync(fixtureDir, { recursive: true, force: true });
  }
});

test('a module-mock file that fails cannot present as green', () => {
  const fixtureDir = path.join(REPO_ROOT, 'temp', `tsx-runner-mm-${process.pid}`);
  mkdirSync(fixtureDir, { recursive: true });
  // Uses mock.module, so the runner classifies it into the module-mock lane, and
  // calls test() at top level — exactly the shape that --test skipped.
  writeFileSync(
    path.join(fixtureDir, 'mm-fails.test.ts'),
    [
      "import { mock, test } from 'node:test';",
      "mock.module('node:os', { namedExports: { hostname: () => 'fixture-host' } });",
      "test('deliberately failing module-mock suite', () => {",
      "  throw new Error('MM-FIXTURE-EXECUTED');",
      '});',
    ].join('\n') + '\n',
  );

  try {
    const result = spawnSync(
      process.execPath,
      [RUNNER_PATH, '--cwd', REPO_ROOT, path.relative(REPO_ROOT, fixtureDir)],
      { cwd: REPO_ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 180_000 },
    );
    const out = `${result.stdout ?? ''}${result.stderr ?? ''}`;

    assert.match(out, /module_mock=1/, `the fixture must land in the module-mock lane\n${out}`);
    assert.notEqual(result.status, 0, `a failing module-mock file must fail the run\n${out}`);
    assert.ok(
      out.includes('MM-FIXTURE-EXECUTED'),
      `the file must actually execute, not be skipped\n${out}`,
    );
    assert.ok(
      !/skipping running files/.test(out),
      `node must not report the recursive-run skip\n${out}`,
    );
    assert.match(out, /failed=1/, `the failure must be counted\n${out}`);
  } finally {
    rmSync(fixtureDir, { recursive: true, force: true });
  }
});

test('a failing run executes every file and aggregates all failures', () => {
  // temp/ is gitignored and inside the repo, so `yarn exec tsx` still resolves
  // the workspace. Cleanup removes only this uniquely named subdirectory.
  const fixtureDir = path.join(REPO_ROOT, 'temp', `tsx-runner-e2e-${process.pid}`);
  mkdirSync(fixtureDir, { recursive: true });
  const write = (name, body) => writeFileSync(path.join(fixtureDir, name), body);
  write('a-fails.test.ts', "console.log('E2E-MARKER-A');\nprocess.exit(1);\n");
  write('b-fails.test.ts', "console.log('E2E-MARKER-B');\nprocess.exit(1);\n");
  write('c-passes.test.ts', "console.log('E2E-MARKER-C');\n");

  try {
    const result = spawnSync(
      process.execPath,
      [RUNNER_PATH, '--cwd', REPO_ROOT, '--workers', '1', path.relative(REPO_ROOT, fixtureDir)],
      { cwd: REPO_ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 180_000 },
    );
    const out = `${result.stdout ?? ''}${result.stderr ?? ''}`;

    assert.notEqual(result.status, 0, `a run with failing files must exit non-zero\n${out}`);

    // Execution contract: every file ran, including the one after both failures.
    for (const marker of ['E2E-MARKER-A', 'E2E-MARKER-B', 'E2E-MARKER-C']) {
      assert.ok(out.includes(marker), `${marker} missing — the runner stopped early\n${out}`);
    }

    // Aggregation contract: both failures reported, not just the first.
    assert.ok(
      /\[tsx-tests\] summary .*discovered=3 assigned=3 .*failed=2/.test(out),
      `summary should report 3 files and 2 failures\n${out}`,
    );
    assert.ok(out.includes('a-fails.test.ts exit=1'), `first failure not listed\n${out}`);
    assert.ok(out.includes('b-fails.test.ts exit=1'), `second failure not listed\n${out}`);
  } finally {
    rmSync(fixtureDir, { recursive: true, force: true });
  }
});

test('the artifact records the worker contract and every assigned file exactly once', () => {
  const artifact = buildArtifact(report());
  assert.equal(artifact.kind, 'tsx-tests');
  assert.equal(artifact.workspace, 'gateway');
  assert.equal(artifact.workers, 2);
  assert.equal(artifact.discoveredCount, 3);
  assert.equal(artifact.assignedCount, 3);
  assert.deepEqual(artifact.assignment, {
    ok: true,
    assignedTotal: 3,
    missing: [],
    duplicate: [],
    unexpected: [],
  });
  assert.equal(artifact.status, 'fail');
  assert.deepEqual(artifact.files.map((entry) => entry.file).sort(), [
    'src/a.test.ts',
    'src/b.test.ts',
    'src/c.test.ts',
  ]);
  assert.equal(new Set(artifact.files.map((entry) => entry.file)).size, 3);
  assert.deepEqual(
    artifact.files.find((entry) => entry.file === 'src/b.test.ts'),
    {
      file: 'src/b.test.ts',
      lane: 'parallel',
      worker: 1,
      ms: 1200,
      status: 'fail',
    },
  );
  assert.deepEqual(artifact.failures, [{ label: 'src/b.test.ts', status: 1 }]);
  assert.doesNotThrow(() => JSON.parse(JSON.stringify(artifact)));
});

test('a lost file surfaces in the artifact instead of a silent discovered===assigned', () => {
  const partition = partitionOf(REPORT_FILES, 2);
  partition.parallel[1].pop();
  const artifact = buildArtifact(report({ partition }));
  assert.equal(artifact.discoveredCount, 3);
  assert.equal(artifact.assignedCount, 2);
  assert.equal(artifact.assignment.ok, false);
  assert.deepEqual(artifact.assignment.missing, ['src/b.test.ts']);
  assert.ok(
    summaryLines(report({ partition }))[0].includes('discovered=3 assigned=2'),
    'the summary must show the mismatch rather than two equal derived counts',
  );
});

test('module-mock files carry their own duration and verdict', () => {
  // Previously these files shared one batch process, so the artifact recorded a
  // single verdict and no per-file timing. One process per file means each has its
  // own record — and a file with no record is a genuine skip, not a reporting gap.
  const files = ['src/m1.test.ts', 'src/m2.test.ts'];
  const partition = partitionTests(files, { workers: 2, classify: () => 'module-mock' });
  const artifact = buildArtifact({
    workspace: 'gateway',
    workers: 2,
    discovered: files,
    partition,
    records: [
      { file: 'src/m1.test.ts', label: 'src/m1.test.ts', ms: 900, status: 0 },
      { file: 'src/m2.test.ts', label: 'src/m2.test.ts', ms: 400, status: 1 },
    ],
    failures: [{ label: 'src/m2.test.ts', status: 1 }],
    totalMs: 1300,
    toLabel: (file) => file,
  });
  assert.deepEqual(
    artifact.files.map((entry) => [entry.file, entry.lane, entry.ms, entry.status]),
    [
      ['src/m1.test.ts', 'module-mock', 900, 'ok'],
      ['src/m2.test.ts', 'module-mock', 400, 'fail'],
    ],
  );
});

test('module-mock tests honor the requested TypeScript decorator configuration', () => {
  mkdirSync(path.join(REPO_ROOT, 'temp'), { recursive: true });
  const dir = mkdtempSync(path.join(REPO_ROOT, 'temp', 'farmslot-tsconfig-'));
  writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ type: 'module' }));
  const config = path.join(dir, 'tsconfig.json');
  const probe = path.join(dir, 'decorators.test.ts');
  writeFileSync(config, JSON.stringify({ compilerOptions: { experimentalDecorators: true } }));
  writeFileSync(
    probe,
    `
    import assert from 'node:assert/strict';
    import { mock, test } from 'node:test';
    mock.module('node:os', { namedExports: { platform: () => 'test' } });
    function field(_target: object, name: string) { assert.equal(name, 'value'); }
    class Subject { @field value = 1; }
    test('legacy decorators', () => assert.equal(new Subject().value, 1));
  `,
  );
  try {
    const result = spawnSync(
      process.execPath,
      [RUNNER_PATH, '--cwd', REPO_ROOT, '--tsconfig', config, probe],
      {
        cwd: REPO_ROOT,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    assert.equal(result.status, 0, `${result.stdout ?? ''}${result.stderr ?? ''}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// A workspace-like fixture inside the repo (the runner launches tests through
// `yarn exec`), with one test that records the tmux environment it was given.
function sandboxFixture(testBody) {
  const fixture = mkdtempSync(path.join(QUALITY_DIR, '.tmux-sandbox-fixture-'));
  const report = path.join(fixture, 'env.json');
  writeFileSync(path.join(fixture, 'tsconfig.json'), '{}');
  mkdirSync(path.join(fixture, 'src'));
  writeFileSync(
    path.join(fixture, 'src', 'env.test.ts'),
    `import { writeFileSync } from 'node:fs';
import test from 'node:test';
test('records its tmux environment', async () => {
  writeFileSync(${JSON.stringify(report)}, JSON.stringify({
    TMUX: process.env.TMUX ?? null,
    TMUX_PANE: process.env.TMUX_PANE ?? null,
    TMUX_TMPDIR: process.env.TMUX_TMPDIR ?? null,
    FARMSLOT_TMUX_SANDBOX: process.env.FARMSLOT_TMUX_SANDBOX ?? null,
    TMPDIR: process.env.TMPDIR ?? null,
    SHELL: Object.keys(process.env).filter((key) => ${JSON.stringify(WORKER_SHELL_KEYS)}.includes(key)),
    FARM: Object.fromEntries(${JSON.stringify(OPERATOR_FARM_ENV)}.map((key) => [key, process.env[key] ?? null])),
    EXPLICIT_FARM: {
      FARMSLOT_DEMO_POOL: process.env.FARMSLOT_DEMO_POOL ?? null,
      FARMSLOT_RUN_ARCHIVE_ROOT: process.env.FARMSLOT_RUN_ARCHIVE_ROOT ?? null,
    },
  }));
  ${testBody}
});
`,
  );
  // As if launched from a tmux pane. Nothing listens on this socket, and no
  // test may see it.
  const env = {
    ...process.env,
    TMUX: `${path.join(fixture, 'no-server.sock')},1,0`,
    TMUX_PANE: '%9',
  };
  const args = [RUNNER_PATH, '--cwd', fixture, '--tsconfig', 'tsconfig.json', 'src'];
  return { fixture, report, env, args };
}

test('test processes get the private tmux sandbox environment and no $TMUX, and the run removes it', (t) => {
  const { fixture, report, env, args } = sandboxFixture('');
  t.after(() => rmSync(fixture, { recursive: true, force: true }));

  const run = spawnSync(process.execPath, args, { encoding: 'utf8', env });

  assert.equal(run.status, 0, `${run.stdout}${run.stderr}`);
  const seen = JSON.parse(readFileSync(report, 'utf8'));
  assert.equal(seen.TMUX, null);
  assert.equal(seen.TMUX_PANE, null);
  assert.equal(
    seen.FARMSLOT_TMUX_SANDBOX,
    path.join(seen.TMUX_TMPDIR, `tmux-${process.getuid?.() ?? 0}`, 'default'),
  );
  assert.equal(existsSync(seen.TMUX_TMPDIR), false, 'the run removes its sandbox directory');
});

test('test files never see the credentials, Co-Pilot settings or polling of a worker shell', (t) => {
  const { fixture, report, env, args } = sandboxFixture('');
  t.after(() => rmSync(fixture, { recursive: true, force: true }));
  const shell = Object.fromEntries(WORKER_SHELL_KEYS.map((key) => [key, 'true']));
  // The farm-path opt-in does not bring them back.
  const run = spawnSync(process.execPath, args, {
    encoding: 'utf8',
    env: { ...env, ...shell, [INHERIT_FARM_ENV]: '1' },
  });
  assert.equal(run.status, 0, `${run.stdout}${run.stderr}`);
  assert.deepEqual(JSON.parse(readFileSync(report, 'utf8')).SHELL, []);
});

test('test files run without the operator farm paths unless a run opts in', (t) => {
  const { fixture, report, env, args } = sandboxFixture('');
  t.after(() => rmSync(fixture, { recursive: true, force: true }));
  const explicitOperator = {
    FARMSLOT_DEMO_POOL: '1',
    FARMSLOT_RUN_ARCHIVE_ROOT: path.join(fixture, 'operator', 'run-archive'),
  };
  const operator = {
    ...Object.fromEntries(
      OPERATOR_FARM_ENV.map((key) => [key, path.join(fixture, 'operator', key)]),
    ),
    ...explicitOperator,
  };
  const seen = (extra) => {
    // The parent may run with the opt-in exported: only `extra` decides it here.
    const { [INHERIT_FARM_ENV]: _inherited, ...base } = env;
    const run = spawnSync(process.execPath, args, {
      encoding: 'utf8',
      env: { ...base, ...operator, ...extra },
    });
    assert.equal(run.status, 0, `${run.stdout}${run.stderr}`);
    return JSON.parse(readFileSync(report, 'utf8'));
  };

  const isolated = seen({});
  assert.deepEqual(isolated.FARM, Object.fromEntries(OPERATOR_FARM_ENV.map((key) => [key, null])));
  assert.deepEqual(isolated.EXPLICIT_FARM, {
    FARMSLOT_DEMO_POOL: null,
    FARMSLOT_RUN_ARCHIVE_ROOT: null,
  });
  const inherited = seen({ [INHERIT_FARM_ENV]: '1' });
  assert.deepEqual(inherited.FARM, operator);
  assert.deepEqual(inherited.EXPLICIT_FARM, explicitOperator);
});

test(
  'an interrupted run still removes its tmux sandbox',
  { skip: process.platform === 'win32' },
  async (t) => {
    // The test holds the run open until the runner is signalled.
    const { fixture, report, env, args } = sandboxFixture(
      'await new Promise((resolve) => setTimeout(resolve, 5000));',
    );
    t.after(() => rmSync(fixture, { recursive: true, force: true }));
    const runner = spawn(process.execPath, args, { env, stdio: 'ignore' });
    const closed = new Promise((resolve) =>
      runner.once('close', (_code, signal) => resolve(signal)),
    );
    for (let i = 0; i < 300 && !existsSync(report); i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.ok(existsSync(report), 'the fixture test never started');
    const seen = JSON.parse(readFileSync(report, 'utf8'));
    assert.equal(statSync(path.dirname(seen.FARMSLOT_TMUX_SANDBOX)).mode & 0o777, 0o700);

    runner.kill('SIGTERM');

    assert.equal(await closed, 'SIGTERM', 'the runner dies by the signal it received');
    assert.equal(
      existsSync(seen.TMUX_TMPDIR),
      false,
      'the interrupted run removes its sandbox directory',
    );
  },
);

test('a test file that leaves something in its TMPDIR fails, unless it is a known leaker', () => {
  const known = new Set(['gateway/src/known.test.ts']);
  assert.equal(tmpdirLeakFailure('gateway/src/clean.test.ts', [], known), null);
  assert.match(
    tmpdirLeakFailure('gateway/src/new.test.ts', ['probe-AbC123'], known),
    /gateway\/src\/new\.test\.ts left 1 entry in its TMPDIR: probe-AbC123/,
  );
  assert.equal(tmpdirLeakFailure('gateway/src/known.test.ts', ['old-leak'], known), null);
  // A listed file that left nothing does not fail (it may leak only where a
  // tool is installed), but says the list can shrink.
  assert.equal(tmpdirLeakFailure('gateway/src/known.test.ts', [], known), null);
  assert.match(
    knownLeakerNotice('gateway/src/known.test.ts', [], known),
    /left nothing in its TMPDIR this run: if it no longer leaks anywhere, remove it from KNOWN_TMPDIR_LEAKERS/,
  );
  assert.equal(knownLeakerNotice('gateway/src/known.test.ts', ['old-leak'], known), null);
  assert.equal(knownLeakerNotice('gateway/src/clean.test.ts', [], known), null);
});

test('a test file runs with a private TMPDIR; what it leaves fails it and never reaches the real one', (t) => {
  const { fixture, args, env } = sandboxFixture(
    `const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  mkdtempSync(join(tmpdir(), 'leak-probe-'));`,
  );
  t.after(() => rmSync(fixture, { recursive: true, force: true }));
  const realTmp = tmpdir();
  const before = new Set(readdirSync(realTmp).filter((entry) => entry.startsWith('leak-probe-')));

  const run = spawnSync(process.execPath, args, { encoding: 'utf8', env });

  assert.notEqual(run.status, 0, 'a file that leaks fails the run');
  assert.match(`${run.stdout}${run.stderr}`, /left 1 entry in its TMPDIR: leak-probe-/);
  const after = readdirSync(realTmp).filter((entry) => entry.startsWith('leak-probe-'));
  assert.deepEqual(
    after.filter((entry) => !before.has(entry)),
    [],
    'nothing reached the real TMPDIR',
  );
});

test(
  'an interrupted run stops its test processes before removing their TMPDIR',
  { skip: process.platform === 'win32' },
  async (t) => {
    // The test keeps recreating a path under its TMPDIR (recursively, so the run
    // directory too) until it is stopped.
    const { fixture, report, env, args } = sandboxFixture(
      `const { mkdirSync } = await import('node:fs');
  const { join } = await import('node:path');
  const dir = join(process.env.TMPDIR, 'still-writing');
  setInterval(() => mkdirSync(dir, { recursive: true }), 20);
  await new Promise((resolve) => setTimeout(resolve, 10000));`,
    );
    t.after(() => rmSync(fixture, { recursive: true, force: true }));
    const runner = spawn(process.execPath, args, { env, stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    runner.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    const closed = new Promise((resolve) =>
      runner.once('close', (_code, signal) => resolve(signal)),
    );
    for (let i = 0; i < 300 && !existsSync(report); i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.ok(existsSync(report), 'the fixture test never started');
    const runRoot = path.dirname(path.dirname(JSON.parse(readFileSync(report, 'utf8')).TMPDIR));

    const signalledAt = Date.now();
    runner.kill('SIGTERM');
    assert.equal(await closed, 'SIGTERM');
    // The test process stops promptly: no wait-out of the deadline, no false timeout.
    const shutdownMs = Date.now() - signalledAt;
    assert.ok(shutdownMs < 3000, `shutdown took ${shutdownMs} ms`);
    assert.doesNotMatch(stderr, /did not exit/);
    // Long enough for a surviving test process to recreate the path.
    await new Promise((resolve) => setTimeout(resolve, 500));

    const survived = existsSync(runRoot);
    rmSync(runRoot, { recursive: true, force: true });
    assert.equal(survived, false, 'a test process outlived the run and recreated its TMPDIR');
  },
);

test(
  'an interrupted run stops a process group whose leader exited while a descendant holds its output',
  { skip: process.platform === 'win32' },
  async (t) => {
    const fixture = mkdtempSync(path.join(QUALITY_DIR, '.tmux-sandbox-fixture-'));
    const report = path.join(fixture, 'pids.json');
    let runner;
    t.after(async () => {
      // The runner should have stopped both; this covers a failed assertion.
      if (runner && runner.exitCode === null && runner.signalCode === null) {
        const reaped = new Promise((resolve) => runner.once('close', resolve));
        runner.kill('SIGKILL');
        await reaped;
      }
      const pids = existsSync(report) ? JSON.parse(readFileSync(report, 'utf8')) : {};
      if (pids.descendant) {
        try {
          process.kill(pids.descendant, 'SIGKILL');
        } catch (error) {
          // Already gone: the expected case.
          if (!(error instanceof Error && 'code' in error && error.code === 'ESRCH')) throw error;
        }
      }
      if (pids.tmp) rmSync(path.dirname(path.dirname(pids.tmp)), { recursive: true, force: true });
      rmSync(fixture, { recursive: true, force: true });
    });
    writeFileSync(path.join(fixture, 'tsconfig.json'), '{}');
    mkdirSync(path.join(fixture, 'src'));
    // Two files make two buffered lanes. The descendant inherits this file's
    // output pipes and keeps writing under its TMPDIR after the test exits.
    writeFileSync(
      path.join(fixture, 'src', 'a.test.ts'),
      `import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import test from 'node:test';
test('leaves a descendant behind', () => {
  const script = "const fs = require('node:fs'); setInterval(() => fs.mkdirSync(process.env.TMPDIR + '/still-writing', { recursive: true }), 20);";
  const child = spawn(process.execPath, ['-e', script], { stdio: 'inherit' });
  child.unref();
  writeFileSync(${JSON.stringify(report)}, JSON.stringify({ test: process.pid, launcher: process.ppid, descendant: child.pid, tmp: process.env.TMPDIR }));
});
`,
    );
    writeFileSync(
      path.join(fixture, 'src', 'b.test.ts'),
      "import test from 'node:test';\ntest('b', () => {});\n",
    );
    runner = spawn(
      process.execPath,
      [RUNNER_PATH, '--cwd', fixture, '--tsconfig', 'tsconfig.json', '--workers', '2', 'src'],
      { stdio: 'ignore' },
    );
    const closed = new Promise((resolve) =>
      runner.once('close', (_code, signal) => resolve(signal)),
    );
    const alive = (pid) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch (error) {
        if (error instanceof Error && 'code' in error && error.code === 'ESRCH') return false;
        throw error;
      }
    };
    for (let i = 0; i < 300 && !existsSync(report); i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.ok(existsSync(report), 'the fixture test never started');
    const pids = JSON.parse(readFileSync(report, 'utf8'));
    // Wait until the runner has reaped the launcher (yarn), the process it
    // tracks: only the descendant is left, holding the output pipes.
    for (let i = 0; i < 300 && (alive(pids.test) || alive(pids.launcher)); i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(alive(pids.test), false, 'the test process never exited');
    assert.equal(alive(pids.launcher), false, 'the runner never reaped the launcher');
    assert.equal(alive(pids.descendant), true, `the descendant ${pids.descendant} is running`);

    runner.kill('SIGTERM');
    let shutdownTimer;
    const shutdown = await Promise.race([
      closed,
      new Promise((resolve) => {
        shutdownTimer = setTimeout(() => resolve('still running'), 15_000);
      }),
    ]);
    clearTimeout(shutdownTimer);
    assert.equal(shutdown, 'SIGTERM');
    for (let i = 0; i < 100 && alive(pids.descendant); i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(alive(pids.descendant), false, 'the descendant outlived the interrupted run');
    const runRoot = path.dirname(path.dirname(pids.tmp));
    // Long enough for a surviving descendant to recreate its TMPDIR.
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(existsSync(runRoot), false, 'the run directory was recreated');
  },
);

test(
  'an interrupted run starts no further test file',
  { skip: process.platform === 'win32' },
  async (t) => {
    const fixture = mkdtempSync(path.join(QUALITY_DIR, '.tmux-sandbox-fixture-'));
    t.after(() => rmSync(fixture, { recursive: true, force: true }));
    const started = path.join(fixture, 'a-started');
    const second = path.join(fixture, 'b-started');
    writeFileSync(path.join(fixture, 'tsconfig.json'), '{}');
    mkdirSync(path.join(fixture, 'src'));
    // One lane, a then b: a holds the run open until the runner is signalled.
    writeFileSync(
      path.join(fixture, 'src', 'a.test.ts'),
      `import { writeFileSync } from 'node:fs';
import test from 'node:test';
test('a', async () => {
  writeFileSync(${JSON.stringify(started)}, '');
  await new Promise((resolve) => setTimeout(resolve, 10000));
});
`,
    );
    writeFileSync(
      path.join(fixture, 'src', 'b.test.ts'),
      `import { writeFileSync } from 'node:fs';
import test from 'node:test';
test('b', () => writeFileSync(${JSON.stringify(second)}, ''));
`,
    );
    const runner = spawn(
      process.execPath,
      [RUNNER_PATH, '--cwd', fixture, '--tsconfig', 'tsconfig.json', '--workers', '1', 'src'],
      { stdio: 'ignore' },
    );
    const closed = new Promise((resolve) =>
      runner.once('close', (_code, signal) => resolve(signal)),
    );
    for (let i = 0; i < 300 && !existsSync(started); i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.ok(existsSync(started), 'the first test file never started');

    runner.kill('SIGTERM');
    assert.equal(await closed, 'SIGTERM');
    // Long enough for a file the runner wrongly started to run.
    await new Promise((resolve) => setTimeout(resolve, 2500));

    assert.equal(existsSync(second), false, 'the interrupted run started another test file');
  },
);

test('the per-file timeout defaults, and rejects values outside the timer range', () => {
  assert.equal(resolveFileTimeout({}), DEFAULT_FILE_TIMEOUT_MS);
  assert.equal(resolveFileTimeout({ [FILE_TIMEOUT_ENV]: '' }), DEFAULT_FILE_TIMEOUT_MS);
  assert.equal(resolveFileTimeout({ [FILE_TIMEOUT_ENV]: '2500' }), 2500);
  assert.equal(resolveFileTimeout({ [FILE_TIMEOUT_ENV]: '2147483647' }), 2147483647);
  // 2147483648 is past Node's timer range, which would fire after 1 ms.
  for (const bad of ['0', '-1', '1.5', 'soon', '2147483648']) {
    assert.throws(
      () => resolveFileTimeout({ [FILE_TIMEOUT_ENV]: bad }),
      new RegExp(FILE_TIMEOUT_ENV),
    );
  }
});

test(
  'a file held open by a child it started fails at the timeout, named, with the child killed',
  { skip: process.platform === 'win32' },
  (t) => {
    const fixture = mkdtempSync(path.join(QUALITY_DIR, '.tmux-sandbox-fixture-'));
    const pidFile = path.join(fixture, 'child.pid');
    t.after(() => {
      // The runner should have killed it; this only covers a failed assertion.
      const pid = existsSync(pidFile) ? Number(readFileSync(pidFile, 'utf8')) : 0;
      if (pid) {
        try {
          process.kill(pid, 'SIGKILL');
        } catch (error) {
          // Already gone: the expected case.
          if (!(error instanceof Error && 'code' in error && error.code === 'ESRCH')) throw error;
        }
      }
      rmSync(fixture, { recursive: true, force: true });
    });
    writeFileSync(path.join(fixture, 'tsconfig.json'), '{}');
    mkdirSync(path.join(fixture, 'src'));
    // The test passes, but the child it never stops keeps its process alive.
    writeFileSync(
      path.join(fixture, 'src', 'held.test.ts'),
      `import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import test from 'node:test';
test('starts a child and returns', () => {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
});
`,
    );
    const started = Date.now();
    const run = spawnSync(
      process.execPath,
      [RUNNER_PATH, '--cwd', fixture, '--tsconfig', 'tsconfig.json', '--workers', '1', 'src'],
      { encoding: 'utf8', env: { ...process.env, [FILE_TIMEOUT_ENV]: '2500' }, timeout: 60_000 },
    );
    const elapsed = Date.now() - started;

    assert.equal(run.status, 1, run.stdout + run.stderr);
    assert.match(
      run.stderr,
      /src\/held\.test\.ts did not finish within 2500 ms \(FARMSLOT_TSX_TEST_FILE_TIMEOUT_MS\); killed its process group/,
    );
    assert.ok(elapsed < 30_000, `the run took ${elapsed} ms`);
    assert.ok(existsSync(pidFile), 'the fixture never started its child');
    const pid = Number(readFileSync(pidFile, 'utf8'));
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' }, 'the child outlived its file');
  },
);

test('CI selection runs the affected file and excludes an unrelated failing file', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'ci-selection-'));
  try {
    const included = path.join(root, 'included.test.ts');
    writeFileSync(
      included,
      "import assert from 'node:assert/strict'; import { test } from 'node:test'; test('selected', () => { assert.equal(process.env.FARMSLOT_CI_TEST_SELECTION, undefined); assert.equal(process.env.FARMSLOT_QUALITY_TIMINGS_DIR, undefined); });\n",
    );
    writeFileSync(path.join(root, 'excluded.test.ts'), "throw new Error('unrelated file ran');\n");
    const selection = path.join(root, 'selection.json');
    writeFileSync(selection, JSON.stringify({ root, files: [included] }));
    const result = spawnSync(process.execPath, [RUNNER_PATH, '--cwd', REPO_ROOT, root], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      env: { ...process.env, FARMSLOT_CI_TEST_SELECTION: selection },
    });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /included\.test\.ts/);
    assert.doesNotMatch(result.stdout + result.stderr, /unrelated file ran/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('the shared pool watch reports a pool file a test created during the run', async () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'shared-pool-'));
  try {
    writeFileSync(path.join(directory, 'farm.json'), '{}');
    const watched = watchSharedPool(directory);
    writeFileSync(path.join(directory, 'fixture-a.json'), '{}');
    writeFileSync(path.join(directory, 'fixture-b.json'), '{}');
    rmSync(path.join(directory, 'fixture-b.json'));
    // Let the directory events arrive; fixture-a is caught by the final listing either way.
    await new Promise((resolve) => setTimeout(resolve, 200));
    const touched = watched.stop();
    assert.ok(touched.includes('fixture-a.json'), touched.join(', '));
    assert.ok(!touched.includes('farm.json'), 'a file that was already there is not reported');
    assert.match(
      sharedPoolFailure(touched, directory),
      /shared pool directory .* gained entries during the run/,
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('a run that leaves the shared pool alone passes the pool watch', () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'shared-pool-'));
  try {
    const watched = watchSharedPool(directory);
    assert.deepEqual(watched.stop(), []);
    assert.equal(sharedPoolFailure([], directory), null);
    assert.deepEqual(watchSharedPool(path.join(directory, 'absent')).stop(), []);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

// Batching: parallel files share one `node --test` invocation per batch, while
// every file keeps its own child process, sandbox and verdict.
test('batch size defaults, honours the flag and env, and --no-batch means one file per process', () => {
  assert.equal(resolveBatchSize(undefined, false, {}), DEFAULT_BATCH_SIZE);
  assert.equal(resolveBatchSize('4', false, {}), 4);
  assert.equal(resolveBatchSize(undefined, false, { [BATCH_SIZE_ENV]: '2' }), 2);
  assert.equal(resolveBatchSize(undefined, true, { [BATCH_SIZE_ENV]: '8' }), 1);
  assert.throws(() => resolveBatchSize('0', false, {}), /positive integer/);
  assert.throws(() => resolveBatchSize('2', true, {}), /cannot be combined/);
});

test('only runs of parallel files are batched; module-mock files and lone files run alone', () => {
  const lane = [
    { file: 'm1', moduleMock: true },
    ...['p1', 'p2', 'p3', 'p4', 'p5'].map((file) => ({ file, moduleMock: false })),
  ];
  assert.deepEqual(laneUnits(lane, 2), [
    { file: 'm1', moduleMock: true },
    { batch: ['p1', 'p2'] },
    { batch: ['p3', 'p4'] },
    { file: 'p5', moduleMock: false },
  ]);
  assert.deepEqual(laneUnits(lane, 1), lane, 'batch size 1 keeps the per-file processes');
});

test('a batch runs its files one at a time, each with the per-file preload, under one --test', () => {
  const cmd = batchCommand(['/repo/src/a.test.ts', '/repo/src/b.test.ts'], {
    cwd: '/repo',
    events: '/run/events.jsonl',
    fileTimeoutMs: 180_000,
  });
  assert.equal(cmd.filter((part) => part === '--test').length, 1);
  assert.ok(cmd.includes('--test-concurrency=1'), 'files of a batch never overlap');
  assert.ok(cmd.includes('--test-timeout=180000'), 'each file keeps the per-file deadline');
  const preload = cmd.findIndex((part) => part.endsWith('/lib/tsx-batch-file.mjs'));
  assert.ok(preload > 0 && preload < cmd.indexOf('tsx'), 'the preload sets TMPDIR before tsx');
  assert.ok(cmd.includes('--test-reporter-destination=/run/events.jsonl'));
  assert.deepEqual(cmd.slice(-2), ['src/a.test.ts', 'src/b.test.ts']);
  assert.ok(!cmd.includes('--experimental-test-module-mocks'));
});

test('batch outcomes keep each file result and fail a file that never reported', (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'batch-outcomes-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const [a, b, c] = ['a', 'b', 'c'].map((name) => {
    const file = path.join(dir, `${name}.test.ts`);
    writeFileSync(file, '');
    return file;
  });
  const line = (file, fields) =>
    JSON.stringify({ name: path.relative(dir, file), file, ms: 5, ...fields });
  const lines = [
    // A nested test of a child that kept the --test context: not a file result.
    JSON.stringify({ name: 'inner', file: a, ms: 1, passed: false, exitCode: null }),
    line(a, { passed: true, exitCode: null }),
    line(b, { passed: false, exitCode: 3 }),
    JSON.stringify({ name: path.relative(dir, c), file: c, started: true }),
  ];
  assert.deepEqual(batchOutcomes(lines, [a, b, c], dir), [
    { file: a, ms: 5, status: 0 },
    { file: b, ms: 5, status: 3 },
    { file: c, missing: true, started: true },
  ]);
  assert.deepEqual(batchOutcomes([], [a], dir), [{ file: a, missing: true, started: false }]);
  assert.deepEqual(
    batchOutcomes([line(a, { passed: false, exitCode: null, timedOut: true })], [a], dir),
    [{ file: a, ms: 5, status: 1, timedOut: true }],
  );
});

test('NODE_COMPILE_CACHE defaults to the checkout cache and keeps a caller choice', () => {
  assert.deepEqual(compileCacheEnv({}, '/repo'), {
    NODE_COMPILE_CACHE: '/repo/.cache/node-compile',
  });
  assert.deepEqual(compileCacheEnv({ NODE_COMPILE_CACHE: '/mine' }, '/repo'), {});
});

/** Run the runner over fixture files, counting every Node process the run starts. */
function countedRun(t, files, args, extraEnv = {}) {
  const fixtureDir = path.join(REPO_ROOT, 'temp', `tsx-runner-batch-${process.pid}-${Date.now()}`);
  mkdirSync(fixtureDir, { recursive: true });
  t.after(() => rmSync(fixtureDir, { recursive: true, force: true }));
  for (const [name, body] of Object.entries(files))
    writeFileSync(path.join(fixtureDir, name), body);
  const counter = path.join(fixtureDir, 'count.cjs');
  const log = path.join(fixtureDir, 'processes.log');
  writeFileSync(
    counter,
    `require('node:fs').appendFileSync(${JSON.stringify(log)}, process.pid + '\\n');\n`,
  );
  const {
    NODE_COMPILE_CACHE: _cache,
    [BATCH_SIZE_ENV]: _size,
    [WORKERS_ENV]: _workers,
    ...env
  } = process.env;
  const result = spawnSync(
    process.execPath,
    [RUNNER_PATH, '--cwd', REPO_ROOT, ...args, path.relative(REPO_ROOT, fixtureDir)],
    {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 120_000,
      env: { ...env, NODE_OPTIONS: `--require ${counter}`, ...extraEnv },
    },
  );
  // Unique pids: tsx loads the counter again in its loader thread.
  const processes = existsSync(log)
    ? new Set(readFileSync(log, 'utf8').trim().split('\n')).size
    : 0;
  return { result, out: `${result.stdout ?? ''}${result.stderr ?? ''}`, processes, fixtureDir };
}

const recordEnv = (report, name) =>
  [
    "import { readFileSync, writeFileSync } from 'node:fs';",
    "import { test } from 'node:test';",
    `test('${name} records its environment', () => {`,
    `  const status = process.env.FARMSLOT_TEST_STATUS_FILE;`,
    `  const seen = { ppid: process.ppid, status, statusText: readFileSync(status, 'utf8'),`,
    `    TMPDIR: process.env.TMPDIR, SANDBOX: process.env.FARMSLOT_TMUX_SANDBOX,`,
    `    TMUX: process.env.TMUX ?? null, HOME: process.env.FARMSLOT_HOME ?? null,`,
    `    CONTEXT: process.env.NODE_TEST_CONTEXT, CACHE: process.env.NODE_COMPILE_CACHE };`,
    // Dirty the status file: the next file of the batch must still start from an empty one.
    `  writeFileSync(status, '{"slots":[{"id":"dirty"}]}');`,
    `  writeFileSync(${JSON.stringify(report)} + '.${name}.json', JSON.stringify(seen));`,
    '});',
  ].join('\n') + '\n';

test('batching starts fewer processes than one process per file, for the same verdicts', (t) => {
  const files = Object.fromEntries(
    ['a', 'b', 'c'].map((name) => [
      `${name}.test.ts`,
      "import { test } from 'node:test';\ntest('passes', () => {});\n",
    ]),
  );
  const unbatched = countedRun(t, files, ['--no-batch']);
  const batched = countedRun(t, files, []);
  assert.equal(unbatched.result.status, 0, unbatched.out);
  assert.equal(batched.result.status, 0, batched.out);
  assert.match(unbatched.out, /batch_size=1 invocations=3/);
  assert.match(batched.out, /batch_size=16 invocations=1/);
  for (const run of [unbatched, batched])
    assert.match(run.out, /discovered=3 assigned=3 .*parallel=3 failed=0/);
  // The runner, then per file yarn and Node unbatched; one yarn and `node --test` parent
  // for the batch, which starts one child per file.
  assert.equal(unbatched.processes, 1 + 2 * 3, `unbatched started ${unbatched.processes}`);
  assert.equal(batched.processes, 1 + 2 + 3, `batched started ${batched.processes}`);
  assert.ok(batched.processes < unbatched.processes);
});

test('a batched file keeps its own sandbox, status file and stripped farm env', (t) => {
  const report = path.join(REPO_ROOT, 'temp', `tsx-runner-batch-env-${process.pid}`);
  t.after(() => {
    for (const name of ['a', 'b']) rmSync(`${report}.${name}.json`, { force: true });
  });
  const run = countedRun(
    t,
    { 'a.test.ts': recordEnv(report, 'a'), 'b.test.ts': recordEnv(report, 'b') },
    [],
    { TMUX: '/no/server,1,0', FARMSLOT_HOME: '/operator/home' },
  );
  assert.equal(run.result.status, 0, run.out);
  const [a, b] = ['a', 'b'].map((name) =>
    JSON.parse(readFileSync(`${report}.${name}.json`, 'utf8')),
  );
  assert.equal(a.ppid, b.ppid, 'both files ran under one batch process');
  for (const key of ['status', 'TMPDIR', 'SANDBOX']) assert.notEqual(a[key], b[key], key);
  for (const seen of [a, b]) {
    assert.equal(seen.statusText, '{"slots":[]}\n', 'each file starts from an empty status file');
    assert.equal(seen.TMUX, null);
    assert.equal(seen.HOME, null);
    assert.equal(seen.CONTEXT, '1');
    assert.equal(seen.CACHE, path.join(REPO_ROOT, '.cache', 'node-compile'));
    assert.equal(existsSync(seen.TMPDIR), false, 'the run removes each file TMPDIR');
    assert.equal(existsSync(path.dirname(path.dirname(seen.SANDBOX))), false);
  }
  const chosen = countedRun(t, { 'a.test.ts': recordEnv(report, 'a') }, [], {
    NODE_COMPILE_CACHE: path.join(REPO_ROOT, 'temp', 'own-cache'),
  });
  assert.equal(chosen.result.status, 0, chosen.out);
  assert.equal(
    JSON.parse(readFileSync(`${report}.a.json`, 'utf8')).CACHE,
    path.join(REPO_ROOT, 'temp', 'own-cache'),
  );
});

test('a failing or leaking file in a batch is reported by name with its own exit status', (t) => {
  const pass = "import { test } from 'node:test';\ntest('passes', () => {});\n";
  const run = countedRun(
    t,
    {
      'a-passes.test.ts': pass,
      'b-fails.test.ts':
        "import { test } from 'node:test';\nconsole.log('B-DIAGNOSTIC');\ntest('fails', () => { process.exitCode = 3; });\n",
      'c-leaks.test.ts': `import { mkdtempSync } from 'node:fs';\nimport { tmpdir } from 'node:os';\nimport { join } from 'node:path';\nmkdtempSync(join(tmpdir(), 'batch-leak-'));\n${pass}`,
      'd-passes.test.ts': pass,
    },
    [],
  );
  assert.notEqual(run.result.status, 0, run.out);
  assert.match(run.out, /batch_size=16 invocations=1/);
  assert.match(run.out, /discovered=4 assigned=4 .*failed=2/);
  assert.ok(run.out.includes('B-DIAGNOSTIC'), `the failing file's own output is shown\n${run.out}`);
  assert.match(run.out, /c-leaks\.test\.ts left 1 entry in its TMPDIR: batch-leak-/);
  const failures = run.out.slice(run.out.indexOf('[tsx-tests] failures:')).split('\n');
  assert.ok(
    failures.some((line) => /b-fails\.test\.ts exit=3$/.test(line)),
    run.out,
  );
  assert.ok(
    failures.some((line) => /c-leaks\.test\.ts exit=1$/.test(line)),
    run.out,
  );
  assert.ok(!failures.some((line) => /-passes\.test\.ts/.test(line)), run.out);
});

test('a stalled batched file hits its own deadline; the next file still runs and passes', (t) => {
  const pass = "import { test } from 'node:test';\ntest('passes', () => {});\n";
  const fileTimeoutMs = 3000;
  const pidFile = path.join(REPO_ROOT, 'temp', `tsx-runner-stall-pid-${process.pid}-${Date.now()}`);
  t.after(() => {
    if (existsSync(pidFile)) {
      const pid = Number(readFileSync(pidFile, 'utf8'));
      if (pid) {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          // Already terminated by the runner's timeout cleanup.
        }
      }
      rmSync(pidFile, { force: true });
    }
  });
  const run = countedRun(
    t,
    {
      // Never finishes its test, and leaves a child holding its inherited output pipe.
      'a-stalls.test.ts':
        [
          "import { spawn } from 'node:child_process';",
          "import { writeFileSync } from 'node:fs';",
          "import { test } from 'node:test';",
          "test('stalls', () => {",
          "  const child = spawn('sleep', ['60'], { stdio: 'inherit' });",
          `  writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));`,
          '  setInterval(() => {}, 1000);',
          '  return new Promise(() => {});',
          '});',
        ].join('\n') + '\n',
      'b-healthy.test.ts': pass,
    },
    [],
    { [FILE_TIMEOUT_ENV]: String(fileTimeoutMs) },
  );
  assert.notEqual(run.result.status, 0, run.out);
  assert.match(run.out, /batch_size=16 invocations=1/);
  assert.match(
    run.out,
    new RegExp(
      `a-stalls\\.test\\.ts did not finish within ${fileTimeoutMs} ms \\(FARMSLOT_TSX_TEST_FILE_TIMEOUT_MS\\); its batch stopped it and went on`,
    ),
  );
  assert.match(run.out, /discovered=2 assigned=2 .*failed=1/);
  const failures = run.out
    .split('\n')
    .filter((line) => line.startsWith('[tsx-tests]   - ') && / exit=\d+$/.test(line));
  assert.deepEqual(
    failures.map((line) => line.replace(/^.*\//, '')),
    ['a-stalls.test.ts exit=1'],
    'only the stalled file fails; the healthy file after it passes',
  );
  assert.ok(existsSync(pidFile), 'the stalled file started its inherited-stdio child');
  const childPid = Number(readFileSync(pidFile, 'utf8'));
  assert.throws(() => process.kill(childPid, 0), { code: 'ESRCH' }, 'the child was cleaned up');
  // One per-file deadline plus startup headroom, well short of waiting out `sleep 60`.
  assert.ok(Number(/total_ms=(\d+)/.exec(run.out)[1]) < 2 * fileTimeoutMs + 6000, run.out);

  // A synchronous CPU spin blocks the child's main event loop; the off-thread watchdog must
  // still enforce the per-file deadline and let the following healthy file run and pass.
  const syncRun = countedRun(
    t,
    {
      'a-sync-stall.test.ts':
        "import { test } from 'node:test';\ntest('sync spin', () => { const end = Date.now() + 30_000; while (Date.now() < end) {} });\n",
      'b-healthy.test.ts': pass,
    },
    [],
    { [FILE_TIMEOUT_ENV]: String(fileTimeoutMs) },
  );
  assert.notEqual(syncRun.result.status, 0, syncRun.out);
  assert.match(
    syncRun.out,
    new RegExp(
      `a-sync-stall\\.test\\.ts did not finish within ${fileTimeoutMs} ms \\(FARMSLOT_TSX_TEST_FILE_TIMEOUT_MS\\); its batch stopped it and went on`,
    ),
  );
  assert.match(syncRun.out, /discovered=2 assigned=2 .*failed=1/);
  assert.ok(Number(/total_ms=(\d+)/.exec(syncRun.out)[1]) < 2 * fileTimeoutMs + 6000, syncRun.out);
});

// ci:local's local preflight (scripts/quality/ci-local.mjs). These cases live in this file
// because it is the one the root quality run and PR selection both run.
const CHANGELOG_CHECK = path.join(QUALITY_DIR, 'check-workspace-changelogs.mjs');

/** The caller's environment without Git's location variables: fixture Git stays in its cwd. */
function fixtureGitEnv() {
  const { GITHUB_EVENT_PATH: _event, FARMSLOT_CI_BASE_REF: _base, ...env } = process.env;
  for (const key of GIT_LOCATION_ENV) delete env[key];
  return { ...env, GIT_CONFIG_GLOBAL: '/dev/null' };
}

/** A checkout with one @farmslot/* workspace, committed and published as origin/main. */
function notesRepo(t) {
  const root = mkdtempSync(path.join(tmpdir(), 'ci-local-notes-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const write = (file, content) => {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), content);
  };
  write('package.json', JSON.stringify({ private: true, workspaces: ['packages/*'] }));
  write('packages/a/package.json', JSON.stringify({ name: '@farmslot/a', version: '1.0.0' }));
  write('packages/a/CHANGELOG.md', '# Changelog\n\n## Unreleased\n');
  write('packages/a/src/index.ts', 'export const a = 1;\n');
  const env = fixtureGitEnv();
  const git = (...args) => {
    const result = spawnSync(
      'git',
      ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.com', ...args],
      { cwd: root, encoding: 'utf8', env },
    );
    assert.equal(result.status, 0, result.stderr);
  };
  git('init', '-q', '-b', 'main');
  git('add', '.');
  git('commit', '-q', '--no-gpg-sign', '-m', 'chore: fixture');
  git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  const check = (...flags) =>
    spawnSync(process.execPath, [CHANGELOG_CHECK, ...flags], { cwd: root, encoding: 'utf8', env });
  return { root, write, git, check };
}

test('local CI checks the branch release notes, committed or not, before the parity guards', (t) => {
  const repo = notesRepo(t);
  const step = localPreflightSteps([], repo.root).find(([name]) => name === 'branch release notes');
  assert.deepEqual(step[1].slice(1), [
    'scripts/quality/check-workspace-changelogs.mjs',
    '--pr-diff',
    '--working-tree',
  ]);
  assert.ok(
    !localPreflightSteps(null, repo.root).some(([name]) => name === 'branch release notes'),
    'without a diff base there is no branch to check',
  );

  // An uncommitted source change: the committed diff is empty, so only the working tree shows it.
  repo.write('packages/a/src/index.ts', 'export const a = 2;\n');
  assert.equal(repo.check('--pr-diff').status, 0);
  const missing = repo.check('--pr-diff', '--working-tree');
  assert.equal(missing.status, 1, missing.stdout);
  assert.match(missing.stderr, /packages\/a code changed .* but it has no release note/);
  // A new, untracked fragment is the note.
  repo.write('packages/a/.changes/feat-local.md', '- Faster local checks.\n');
  const noted = repo.check('--pr-diff', '--working-tree');
  assert.equal(noted.status, 0, noted.stderr);
});

test('a release commit does not excuse uncommitted code without a note', (t) => {
  const repo = notesRepo(t);
  repo.write('packages/a/CHANGELOG.md', '# Changelog\n\n## Unreleased\n\n## 1.0.1\n\n- Cut.\n');
  repo.git('commit', '-q', '--no-gpg-sign', '-am', 'chore(release): cut a@1.0.1');
  assert.equal(repo.check('--pr-diff', '--working-tree').status, 0, 'a clean release passes');
  repo.write('packages/a/src/index.ts', 'export const a = 2;\n');
  const dirty = repo.check('--pr-diff', '--working-tree');
  assert.equal(dirty.status, 1, dirty.stdout);
  assert.match(dirty.stderr, /packages\/a must add at least one new non-placeholder bullet/);
});

test('a version bump released on the branch does not cover uncommitted code', (t) => {
  const repo = notesRepo(t);
  // A real cut: the version moves and CHANGELOG.md gains that version's section.
  repo.write('packages/a/package.json', JSON.stringify({ name: '@farmslot/a', version: '1.0.1' }));
  repo.write('packages/a/CHANGELOG.md', '# Changelog\n\n## Unreleased\n\n## 1.0.1\n\n- Cut.\n');
  repo.git('commit', '-q', '--no-gpg-sign', '-am', 'chore(release): cut a@1.0.1');
  assert.equal(repo.check('--pr-diff', '--working-tree').status, 0, 'the clean cut passes');
  repo.write('packages/a/src/index.ts', 'export const a = 2;\n');
  const dirty = repo.check('--pr-diff', '--working-tree');
  assert.equal(dirty.status, 1, dirty.stdout);
  assert.match(dirty.stderr, /packages\/a must add at least one new non-placeholder bullet/);
  repo.write('packages/a/.changes/feat-after-cut.md', '- Work after the cut.\n');
  const noted = repo.check('--pr-diff', '--working-tree');
  assert.equal(noted.status, 0, noted.stderr);
});

test('an untracked file Git would quote still counts as a workspace change', (t) => {
  const repo = notesRepo(t);
  repo.write('packages/a/src/café.ts', 'export const café = 1;\n');
  const missing = repo.check('--pr-diff', '--working-tree');
  assert.equal(missing.status, 1, missing.stdout);
  assert.match(missing.stderr, /packages\/a code changed \(packages\/a\/src\/café\.ts\)/);
});

test('local CI rebuilds only the workspace dist/ that is stale, before the parity guards', async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'ci-local-dist-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const write = (file, content) => {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), content);
  };
  const build = 'rm -rf dist && tsc --project tsconfig.json';
  for (const name of ['fresh', 'stale', 'unbuilt']) {
    write(
      `packages/${name}/package.json`,
      JSON.stringify({ name: `@f/${name}`, scripts: { build } }),
    );
    write(`packages/${name}/src/index.ts`, `export const ${name} = 1;\n`);
  }
  // A stand-in compiler that writes an empty build, so the fixture needs no TypeScript.
  write(
    'node_modules/.bin/tsc',
    '#!/bin/sh\nwhile [ "$1" != "--outDir" ]; do shift; done\nmkdir -p "$2"\n',
  );
  spawnSync('chmod', ['+x', path.join(root, 'node_modules/.bin/tsc')]);
  await buildDistAtomic(root, ['@f/fresh', '@f/stale'], () => {});
  const refresh = () =>
    localPreflightSteps(null, root).find(([name]) => name === 'refresh stale workspace dist');
  assert.equal(refresh(), undefined, 'every dist/ is current');

  write('packages/stale/src/index.ts', 'export const stale = 2;\n');
  assert.deepEqual(refresh()[1], ['node', 'scripts/build-dist-atomic.mjs', root, '@f/stale']);
  // A legacy dist/ without a recorded hash is stale too; a package never built is left alone.
  rmSync(path.join(root, 'packages/fresh/dist/.build-hash'));
  assert.deepEqual(refresh()[1].slice(3), ['@f/fresh', '@f/stale']);

  await buildDistAtomic(root, ['@f/fresh', '@f/stale'], () => {});
  assert.equal(refresh(), undefined);
  assert.equal(
    readFileSync(path.join(root, 'packages/stale/dist/.build-hash'), 'utf8').trim(),
    inputHash(root, '@f/stale', workspacePackages(root)),
  );
});

test('a leftover process is a run failure in the summary and artifact, blaming no file', (t) => {
  const pass = "import { test } from 'node:test';\ntest('passes', () => {});\n";
  const timings = path.join(REPO_ROOT, 'temp', `tsx-runner-leftover-timings-${process.pid}`);
  t.after(() => rmSync(timings, { recursive: true, force: true }));
  const run = countedRun(
    t,
    {
      // Passes, and leaves a process that closed its output running in the batch's group.
      'a-leaves.test.ts': `import { spawn } from 'node:child_process';\nspawn('sleep', ['60'], { stdio: 'ignore' }).unref();\n${pass}`,
      'b-passes.test.ts': pass,
    },
    [],
    { FARMSLOT_QUALITY_TIMINGS_DIR: timings },
  );
  assert.notEqual(run.result.status, 0, run.out);
  assert.match(run.out, /discovered=2 assigned=2 .*failed=0/);
  assert.match(
    run.out,
    /\[tsx-tests\] run failures \(1\):\n\[tsx-tests\] {3}- a process started by one of these batched files outlived its batch/,
  );
  assert.ok(!run.out.includes('[tsx-tests] failures:'), 'no file is blamed');
  const artifact = JSON.parse(readFileSync(path.join(timings, readdirSync(timings)[0]), 'utf8'));
  assert.equal(artifact.status, 'fail');
  assert.equal(artifact.runFailures.length, 1);
  assert.deepEqual(artifact.failures, []);
  assert.ok(artifact.files.every((file) => file.status === 'ok'));
});
