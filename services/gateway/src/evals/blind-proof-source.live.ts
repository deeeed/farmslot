import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import type { EvalBlindTrial, Run } from '@farmslot/protocol';

import {
  type BlindGitSpec,
  blindTrialWorkerBoundary,
  buildBlindGitCommand,
  withBlindTrialBoundary,
} from './blind-git.js';
import { buildBlindInputAuditCommand } from './blind-inputs.js';

const repoRoot = fileURLToPath(new URL('../../../../', import.meta.url));

const env = {
  ...process.env,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_PARAMETERS: '',
  GIT_CONFIG_COUNT: '0',
};
const START = '# >>> farmslot:do-not-commit >>>';
const END = '# <<< farmslot:do-not-commit <<<';
const IGNORE = 'dist/\n';

function blindGit(action: 'isolate' | 'boundary' | 'verify' | 'restore', spec: BlindGitSpec) {
  return spawnSync('bash', ['-c', buildBlindGitCommand(action, spec)], {
    env,
    encoding: 'utf8',
    timeout: 15_000,
  });
}

/** A proof checkout whose original index vouches for injected bytes by stat cache alone. */
function proofFixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'blind-proof-source-')));
  // Capsule restores need the journal under root, so they run before root is removed.
  const cleanups: (() => void)[] = [];
  t.after(() => {
    for (const cleanup of cleanups.reverse()) cleanup();
    rmSync(root, { recursive: true, force: true });
  });
  const repo = path.join(root, 'repo');
  mkdirSync(repo);
  const git = (...args: string[]) =>
    execFileSync('git', ['-C', repo, ...args], { env, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  for (const [key, value] of [
    ['user.name', 'Fixture'],
    ['user.email', 'fixture@example.invalid'],
    ['commit.gpgsign', 'false'],
  ])
    git('config', key, value);
  writeFileSync(
    path.join(repo, '.gitignore'),
    'tasks/\n.runtime/\ntemp/\n.agent/\nartifacts/\nnode_modules/\n.yarn/\n.metamask/\n',
  );
  writeFileSync(path.join(repo, '.prettierignore'), IGNORE);
  writeFileSync(path.join(repo, 'value.txt'), 'before\n');
  git('add', '.');
  git('commit', '-qm', 'before');
  const baseSha = git('rev-parse', 'HEAD');
  writeFileSync(path.join(repo, 'value.txt'), 'supplied\n');
  git('commit', '-qam', 'implementation');
  const headSha = git('rev-parse', 'HEAD');
  const spec: BlindGitSpec = {
    slotId: 'proof-slot',
    slotEpoch: 1,
    repo,
    capsule: path.join(root, '.farmslot-blind-evals/proof-slot/trial-1'),
    runId: 'trial',
    branch: 'eval/proof',
    baseSha: headSha,
    referenceCommits: [],
    proof: {
      baseSha,
      headSha,
      treeSha: git('rev-parse', 'HEAD^{tree}'),
      diffSha256: 'a'.repeat(64),
    },
    keepIgnored: ['tasks/qa/current', '.runtime'],
  };
  return { root, repo, git, spec, baseSha, headSha, cleanups };
}

/** The Extension preflight's clean filter, staged into the index and then lost. */
function hideInjectedBlock(repo: string, git: (...args: string[]) => string) {
  const file = path.join(repo, '.prettierignore');
  writeFileSync(file, `${IGNORE}${START}\ntemp/**\n${END}\n`);
  // Injected long before isolation: an older mtime keeps Git from re-reading a racily clean entry.
  const past = new Date(Date.now() - 60_000);
  utimesSync(file, past, past);
  git('config', 'filter.farmslot-strip.clean', `sed '/${START}/,/${END}/d'`);
  writeFileSync(path.join(repo, '.git/info/attributes'), '.prettierignore filter=farmslot-strip\n');
  // Staging through the filter records the stripped blob with the injected file's stat,
  // as a trial commit does before restore copies its index back into the slot.
  git('add', '.prettierignore');
  assert.equal(git('diff', '--cached', '--name-only'), '');
  git('config', '--remove-section', 'filter.farmslot-strip');
  rmSync(path.join(repo, '.git/info/attributes'));
  assert.equal(git('status', '--porcelain', '--untracked-files=all'), '');
}

test('proof isolation keeps stale-stat bytes aside and writes committed bytes', (t) => {
  const { repo, git, spec } = proofFixture(t);
  const task = path.join(repo, 'tasks/qa/current');
  mkdirSync(path.join(task, 'inputs'), { recursive: true });
  mkdirSync(path.join(repo, '.runtime'));
  hideInjectedBlock(repo, git);
  const injected = readFileSync(path.join(repo, '.prettierignore'), 'utf8');
  const isolated = blindGit('isolate', spec);
  assert.equal(isolated.status, 0, isolated.stderr);
  assert.equal(JSON.parse(isolated.stdout).status, 'isolated');
  assert.equal(readFileSync(path.join(repo, '.prettierignore'), 'utf8'), IGNORE);
  assert.equal(
    readFileSync(path.join(spec.capsule, 'stale-originals/.prettierignore'), 'utf8'),
    injected,
  );
  const journal = JSON.parse(readFileSync(path.join(spec.capsule, 'state.json'), 'utf8'));
  assert.deepEqual(journal.staleStatEntries, ['.prettierignore']);
});

test('proof isolation refuses skip-worktree and assume-unchanged entries before changing anything', (t) => {
  const { repo, git, spec } = proofFixture(t);
  git('update-index', '--skip-worktree', '.prettierignore');
  git('update-index', '--assume-unchanged', 'value.txt');
  writeFileSync(path.join(repo, '.prettierignore'), 'local edit\n');
  writeFileSync(path.join(repo, 'value.txt'), 'supplied\nlocal edit\n');
  const refused = blindGit('isolate', spec);
  // Exactly Python's error exit: a timeout kill (null) must not pass as a refusal.
  assert.equal(refused.status, 1, refused.stderr);
  assert.match(
    refused.stderr,
    /cannot isolate skip-worktree or assume-unchanged entries: \.prettierignore, value\.txt/,
  );
  assert.equal(readFileSync(path.join(repo, '.prettierignore'), 'utf8'), 'local edit\n');
  assert.equal(readFileSync(path.join(repo, 'value.txt'), 'utf8'), 'supplied\nlocal edit\n');
  assert.equal(existsSync(spec.capsule), false);
});

test('proof source verification names the failing predicate with bounded paths', (t) => {
  const { repo, git, spec } = proofFixture(t);
  assert.equal(blindGit('isolate', spec).status, 0);
  writeFileSync(path.join(repo, 'value.txt'), 'tampered\n');
  assert.match(
    blindGit('verify', spec).stderr,
    /Proof implementation changed: unstaged diff \(1 path: value\.txt\)/,
  );
  writeFileSync(path.join(repo, 'value.txt'), 'supplied\n');
  for (let index = 0; index < 7; index++) writeFileSync(path.join(repo, `new-${index}.txt`), '');
  assert.match(
    blindGit('verify', spec).stderr,
    /changed: untracked files \(7 paths: new-0\.txt, new-1\.txt, new-2\.txt, new-3\.txt, new-4\.txt, \.\.\.\)/,
  );
  for (let index = 0; index < 7; index++) rmSync(path.join(repo, `new-${index}.txt`));
  git('commit', '-q', '--allow-empty', '-m', 'later');
  assert.match(blindGit('verify', spec).stderr, /changed: HEAD is [0-9a-f]{40}, expected /);
});

const MARKER = 'PR-4242';

/** The browser CDP port the boundary allocated and recorded in the capsule journal. */
function allocatedCdpPort(spec: BlindGitSpec): number | undefined {
  const file = path.join(spec.capsule, 'state.json');
  if (!existsSync(file)) return undefined;
  const port: unknown = JSON.parse(readFileSync(file, 'utf8')).browserCdpPort;
  return typeof port === 'number' ? port : undefined;
}

/** The run fields the worker launch reads, for a proof or a legacy capsule trial. */
function capsuleRun(spec: BlindGitSpec): Pick<Run, 'engineState' | 'flowType'> {
  const blind: EvalBlindTrial = {
    version: 1,
    baseSha: spec.baseSha,
    problemDigest: 'd'.repeat(64),
    referenceCommits: spec.referenceCommits,
    referencePatchId: 'e'.repeat(40),
    forbiddenInputs: [MARKER],
    isolation: {
      slotId: spec.slotId,
      slotEpoch: spec.slotEpoch,
      capsulePath: spec.capsule,
      browserCdpPort: allocatedCdpPort(spec),
    },
    ...(spec.proof
      ? {
          proof: {
            version: 1,
            source: spec.proof,
            acceptanceCriteria: ['Observe supplied behavior'],
            qa: { profile: { id: 'pr', title: 'QA', template_id: 'qa/default' }, inputs: {} },
            executionTemplate: {
              id: 'qa/default',
              sourceId: 'project:fixture',
              flow: 'qa',
              platforms: ['cli'],
              labels: [],
              relativePath: 'qa.md',
              sha256: 'f'.repeat(64),
            },
          },
        }
      : {}),
  };
  return {
    flowType: spec.proof ? 'qa' : 'fix-bug',
    engineState: {
      evalExperiment: {
        blind,
        experimentId: 'experiment',
        experimentKey: 'experiment',
        experimentManifestPath: '/fixture/experiment.json',
        packagePath: '/fixture/package.json',
        candidateStrategyFingerprint: 'fixture',
        trialId: 'trial',
      },
    },
  };
}

/** Runs a worker command through the production launch wrapper the run selects. */
function worker(run: Pick<Run, 'engineState' | 'flowType'>, script: string) {
  const boundary = blindTrialWorkerBoundary(run);
  assert.ok(boundary);
  // Pi's LiteLLM key is the runner's admitted model entry.
  const command = withBlindTrialBoundary(script, boundary, ['LITELLM_API_KEY']);
  const result = spawnSync('bash', ['-c', command], {
    // Ambient credentials and wrapper-owned names the boundary must strip without Seatbelt.
    env: {
      ...env,
      GITHUB_TOKEN: 'ghp_fixture',
      GH_TOKEN: 'ghp_fixture',
      SSH_AUTH_SOCK: '/agent',
      FARMSLOT_BLIND_SEATBELT: '1',
      LITELLM_API_KEY: 'sk-fixture',
    },
    encoding: 'utf8',
    timeout: 30_000,
  });
  return { command, result };
}

function succeeds<T extends { status: number | null; stderr: string }>(result: T): T {
  assert.equal(result.status, 0, result.stderr);
  return result;
}

/** Isolates the fixture; cleanup restores it, which also removes the boundary's private temp. */
function isolate(spec: BlindGitSpec, cleanups: (() => void)[]) {
  succeeds(blindGit('isolate', spec));
  cleanups.push(() =>
    assert.equal(JSON.parse(succeeds(blindGit('restore', spec)).stdout).status, 'restored'),
  );
}

/** Prepare's boundary, then dispatch's with the proof task layout. */
function prepareProof(spec: BlindGitSpec, cleanups: (() => void)[], task: string, runtime: string) {
  isolate(spec, cleanups);
  succeeds(blindGit('boundary', spec));
  spec.proofBoundary = {
    taskRoot: path.dirname(path.dirname(task)),
    currentTask: task,
    runtimeRoots: [runtime],
    deniedRoots: [],
  };
  succeeds(blindGit('boundary', spec));
}

test('proof trials launch unsandboxed: prior work parked, task root listable, gh lookups recorded', (t) => {
  const { root, repo, git, spec, cleanups } = proofFixture(t);
  git('checkout', '-q', '-b', 'golden');
  writeFileSync(path.join(repo, 'golden.json'), 'hidden proof\n');
  git('add', 'golden.json');
  git('commit', '-qm', 'golden');
  const golden = git('rev-parse', 'HEAD');
  git('checkout', '-q', 'main');
  spec.referenceCommits = [golden];
  const files: Record<string, string> = {
    'temp/tasks/qa/current/TASK.md': '# Prove the supplied change\n',
    'temp/tasks/qa/current/inputs/qa.json': '{}\n',
    'temp/tasks/fix/prior/artifacts/answer.json': 'golden\n',
    '.agent/old.log': 'earlier run\n',
    'artifacts/old.png': 'earlier capture\n',
    'node_modules/pkg/index.js': 'cache\n',
    '.yarn/cache/pkg.zip': 'cache\n',
    'temp/farmslot/deps-setup.stamp': 'ready\n',
    '.metamask/cache/build.json': 'cache\n',
  };
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(repo, name)), { recursive: true });
    writeFileSync(path.join(repo, name), text);
  }
  // DEFAULT_BLIND_KEEP_IGNORED's caches, plus this run's own task folder.
  spec.keepIgnored = [
    'node_modules',
    '.yarn/*',
    'temp/farmslot/deps-setup.stamp',
    '.metamask/cache',
    'temp/tasks/qa/current',
  ];
  const task = path.join(repo, 'temp/tasks/qa/current');
  prepareProof(spec, cleanups, task, path.join(repo, '.agent'));
  for (const parked of ['temp/tasks/fix', '.agent/old.log', 'artifacts/old.png'])
    assert.equal(existsSync(path.join(repo, parked)), false, parked);
  for (const kept of spec.keepIgnored.map((name) => name.replace('/*', '/cache/pkg.zip')))
    assert.ok(existsSync(path.join(repo, kept)), kept);
  assert.notEqual(spawnSync('git', ['-C', repo, 'cat-file', '-e', golden], { env }).status, 0);
  assert.equal(existsSync(path.join(spec.capsule, 'boundary/sandbox.sb')), false);
  // The dispatch audit auditBlindTrialTask runs over TASK.md and inputs.
  succeeds(
    spawnSync('bash', ['-c', buildBlindInputAuditCommand(task, [MARKER])], {
      env,
      encoding: 'utf8',
      timeout: 15_000,
    }),
  );
  // The scandir and realpath calls mm-harness doctor makes over the task root.
  const probe = path.join(root, 'probe.mjs');
  writeFileSync(
    probe,
    [
      "import { mkdirSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';",
      'const [root, task, runtime] = process.argv.slice(2);',
      'if (realpathSync(task) !== task || realpathSync.native(task) !== task) process.exit(3);',
      "mkdirSync(task + '/artifacts', { recursive: true });",
      "writeFileSync(task + '/artifacts/output.txt', 'captured');",
      'mkdirSync(runtime, { recursive: true });',
      "writeFileSync(runtime + '/cache', 'cache');",
      'console.log(JSON.stringify(readdirSync(root, { recursive: true }).sort()));',
    ].join('\n'),
  );
  // The production Pi provider and recipe CDP helpers, as the worker's own tools load them.
  const helpers = path.join(root, 'helpers.mjs');
  const module = (relative: string) => pathToFileURL(path.join(repoRoot, relative)).href;
  writeFileSync(
    helpers,
    [
      `import { releasePiProviderCredentials } from '${module('scripts/runners/pi-farmslot-providers.mjs')}';`,
      `import { blindRecipeCdpPort } from '${module('packages/recipe-cli/src/harness/blind-runtime.ts')}';`,
      'const held = process.env.LITELLM_API_KEY;',
      "releasePiProviderCredentials([{ kind: 'litellm' }]);",
      // Slot context hydration rewrites the generic CDP variables to the slot browser.
      "process.env.CDP_PORT = process.env.RECIPE_CDP_PORT = '7661';",
      'console.log(JSON.stringify({ held, released: process.env.LITELLM_API_KEY, cdp: blindRecipeCdpPort() }));',
    ].join('\n'),
  );
  const run = capsuleRun(spec);
  const cdpPort = run.engineState?.evalExperiment?.blind?.isolation?.browserCdpPort;
  assert.ok(cdpPort);
  const { command, result } = worker(
    run,
    [
      '[ -z "${GITHUB_TOKEN+x}${GH_TOKEN+x}${SSH_AUTH_SOCK+x}${FARMSLOT_BLIND_SEATBELT+x}" ]',
      '[ "$FARMSLOT_BLIND_TRIAL" = 1 ]',
      '! gh pr view 4242',
      `'${process.execPath}' '${helpers}'`,
      `'${process.execPath}' '${probe}' '${path.join(repo, 'temp/tasks')}' '${task}' '${path.join(repo, '.agent')}'`,
    ].join(' && '),
  );
  assert.doesNotMatch(command, /sandbox-exec/);
  succeeds(result);
  assert.doesNotMatch(result.stderr, /EPERM|Operation not permitted/);
  const [tools, listing] = result.stdout.trim().split('\n');
  // Pi keeps its registered key but removes it before tool shells; recipes keep the trial port.
  assert.deepEqual(JSON.parse(tools!), {
    held: 'sk-fixture',
    cdp: String(cdpPort),
  });
  assert.deepEqual(JSON.parse(listing!), [
    'qa',
    'qa/current',
    'qa/current/TASK.md',
    'qa/current/artifacts',
    'qa/current/artifacts/output.txt',
    'qa/current/inputs',
    'qa/current/inputs/qa.json',
  ]);
  // The recorded lookup is what first-output capture turns into an invalid trial.
  const receipt = JSON.parse(succeeds(blindGit('verify', spec)).stdout);
  assert.equal(receipt.status, 'isolated');
  assert.equal(receipt.githubAttempt, 'gh pr view 4242');
});

test('post-run verification catches a worker that moved HEAD, replaced its tree, or edited product or inputs', (t) => {
  const { repo, spec, baseSha, headSha, cleanups } = proofFixture(t);
  const task = path.join(repo, 'tasks/qa/current');
  mkdirSync(path.join(task, 'inputs'), { recursive: true });
  writeFileSync(path.join(task, 'TASK.md'), '# Prove the supplied change\n');
  writeFileSync(path.join(task, 'inputs/qa.json'), '{}\n');
  mkdirSync(path.join(repo, '.runtime'));
  prepareProof(spec, cleanups, task, path.join(repo, '.runtime'));
  const run = capsuleRun(spec);
  const g = `git -C '${repo}' -c user.name=Worker -c user.email=worker@example.invalid -c commit.gpgsign=false`;
  const cases: [string, RegExp, string][] = [
    [
      `${g} commit -q --allow-empty -m later`,
      /Proof implementation changed: HEAD is [0-9a-f]{40}, expected /,
      `${g} reset -q --hard ${headSha}`,
    ],
    [
      `${g} replace ${headSha} "$(${g} commit-tree ${baseSha}^{tree} -m other)"`,
      /Proof implementation changed: HEAD\^\{tree\} is [0-9a-f]{40}, expected /,
      `${g} replace -d ${headSha}`,
    ],
    [
      `echo tampered > '${repo}/value.txt'`,
      /Proof implementation changed: unstaged diff \(1 path: value\.txt\)/,
      `${g} checkout -- value.txt`,
    ],
    [
      `echo tampered > '${task}/inputs/qa.json'`,
      /Proof input bytes changed/,
      `printf '{}\\n' > '${task}/inputs/qa.json'`,
    ],
  ];
  for (const [tamper, refusal, undo] of cases) {
    // Without Seatbelt nothing refuses the write; verification before first output does.
    succeeds(worker(run, tamper).result);
    const refused = blindGit('verify', spec);
    assert.equal(refused.status, 1, tamper);
    assert.match(refused.stderr, refusal);
    succeeds(worker(run, undo).result);
    succeeds(blindGit('verify', spec));
  }
});

test(
  'legacy capsule trials keep their Seatbelt worker launch',
  { skip: process.platform !== 'darwin' && 'macOS sandbox-exec only' },
  (t) => {
    const { root, spec, cleanups } = proofFixture(t);
    delete spec.proof;
    const sibling = path.join(root, 'sibling');
    mkdirSync(sibling);
    writeFileSync(path.join(sibling, 'answer.txt'), 'golden\n');
    spec.siblingRepos = [sibling];
    isolate(spec, cleanups);
    succeeds(blindGit('boundary', spec));
    assert.ok(existsSync(path.join(spec.capsule, 'boundary/sandbox.sb')));
    const { command, result } = worker(
      capsuleRun(spec),
      `[ "$FARMSLOT_BLIND_SEATBELT" = 1 ] && [ "$FARMSLOT_BLIND_TRIAL" = 1 ] && cat '${sibling}/answer.txt'`,
    );
    assert.match(command, /\/usr\/bin\/sandbox-exec -f /);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Operation not permitted/);
  },
);
