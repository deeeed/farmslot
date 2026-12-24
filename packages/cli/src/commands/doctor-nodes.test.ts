import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { Command } from 'commander';

import { RUNTIME_VERSION } from '@farmslot/agent-runtime/version';
import {
  type GatewayDoctorCheck,
  type GatewayDoctorSection,
  type NodeParityFixAction,
  type NodesListResult,
  PROTOCOL_VERSION,
} from '@farmslot/protocol';

import { GatewayConnectionError } from '../gateway-client.js';
import {
  cliRevisionChecks,
  type LocalCliBuild,
  localCliBuild,
} from '../onboarding/doctor-node-freshness.js';
import { OutputContext } from '../output.js';

import { handledNodeParity, nodeParityOptions } from './doctor-nodes.js';
import {
  fixNodes,
  gatewayInstanceOn,
  type NodeFixDeps,
  type NodeFixOptions,
  runProcess,
} from './doctor-nodes-fix.js';
import { parityView, planNodeFixes, remoteCommands } from './doctor-nodes-plan.js';

const SHA = 'd'.repeat(40);
const copy: NodeParityFixAction = {
  kind: 'copy-file',
  machine: 'b',
  sourceHost: 'me@a.local',
  targetHost: 'me@b.local',
  relativePath: '.config/litellm/api-key',
  secret: true,
};
const corepack: NodeParityFixAction = {
  kind: 'corepack-enable',
  machine: 'b',
  targetHost: 'me@b.local',
  binDir: '/n/my node/bin',
};
const skills: NodeParityFixAction = {
  kind: 'skills-sync',
  machine: 'b',
  targetHost: 'me@b.local',
  skillsDir: '~/my skills',
  baselineHost: 'me@a.local',
  baselineDir: '/skills',
  sha: SHA,
  clone: false,
};
const deploy: NodeParityFixAction = { kind: 'node-deploy', machine: 'b', instance: 'dev' };

const failing = (
  id: string,
  repair: NodeParityFixAction | string,
  machine = 'b',
): GatewayDoctorCheck => {
  const base = { machine, detail: `expected x; ${machine}: missing`, hint: `hint for ${id}` };
  const fix =
    typeof repair === 'string' ? { ...base, manualReason: repair } : { ...base, action: repair };
  return { id, label: id, ok: false, detail: base.detail, hint: base.hint, fixes: [fix] };
};
const passing = (id: string): GatewayDoctorCheck => ({ id, label: id, ok: true, detail: 'same' });
const section = (checks: GatewayDoctorCheck[], machines = ['a', 'b']): GatewayDoctorSection => ({
  id: 'node-parity',
  label: 'Node parity',
  machines,
  checks,
});

const LOCAL = { gatewayIsLocal: true };
const OPTIONS: NodeFixOptions = { dryRun: false, yes: true, deployGateway: null, ...LOCAL };

/** Records every effect; `sections` are the successive gateway answers, the last one repeating. */
function harness(
  sections: (GatewayDoctorSection | Error)[],
  changes: Partial<NodeFixDeps> = {},
  machine?: string,
) {
  const effects: string[] = [];
  let said = '';
  let call = 0;
  const deps: NodeFixDeps = {
    inspect: async () => {
      const answer = sections[Math.min(call++, sections.length - 1)]!;
      if (answer instanceof Error) throw answer;
      return parityView(answer, machine);
    },
    run: async (command, args) => {
      effects.push([command, ...args].join(' '));
      return { exitCode: 0, stderr: '' };
    },
    deployNode: async (params) => {
      effects.push(`deploy ${params.machine} ${params.instance}`);
      return { machine: params.machine, success: true, output: '' };
    },
    deployGateway: async (instance) => {
      effects.push(`gateway deploy ${instance}`);
      return { exitCode: 0, stderr: '' };
    },
    confirm: async () => assert.fail('asked although --yes was given'),
    say: (text) => (said += text),
    settle: { timeoutMs: 200, intervalMs: 1 },
    ...changes,
  };
  return { deps, effects, said: () => said, calls: () => call };
}

test('each action becomes fixed ssh/scp argv with remote paths quoted', () => {
  const remote = (action: NodeParityFixAction) =>
    remoteCommands(action).map(({ command, args }) => [command, ...args.slice(4)]);
  assert.deepEqual(remote(copy), [
    ['ssh', 'me@a.local', "grep -q '[^[:space:]]' ~/'.config/litellm/api-key'"],
    ['ssh', 'me@b.local', "mkdir -p -m 700 ~/'.config/litellm'"],
    ['scp', '-3p', 'me@a.local:.config/litellm/api-key', 'me@b.local:.config/litellm/api-key'],
  ]);
  assert.deepEqual(remote({ ...copy, secret: false })[1], [
    'ssh',
    'me@b.local',
    "mkdir -p ~/'.config/litellm'",
  ]);
  assert.deepEqual(remote(corepack), [
    [
      'ssh',
      'me@b.local',
      `PATH='/n/my node/bin':"$PATH" corepack enable --install-directory '/n/my node/bin' yarn`,
    ],
  ]);
  assert.deepEqual(remote({ ...skills, clone: true }), [
    ['ssh', 'me@b.local', "git clone 'me@a.local:/skills' ~/'my skills'"],
  ]);
  const [[, , sync]] = remote(skills) as [string[]];
  assert.match(sync!, /exit 3.* fetch origin && .*status --porcelain.*exit 3.* checkout d{40}$/);
  assert.deepEqual(remote(deploy), []);
});

test('a Skills checkout that changed after the plan is not moved', async (t) => {
  const repo = mkdtempSync(path.join(os.tmpdir(), 'node-fix-skills-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q', repo]);
  writeFileSync(path.join(repo, 'draft.md'), 'unsaved work');
  const sync = (skillsDir: string) =>
    runProcess('sh', ['-c', remoteCommands({ ...skills, skillsDir })[0]!.args.at(-1)!]);
  assert.deepEqual(await sync(repo), {
    exitCode: 3,
    stderr: 'the checkout has local changes\n',
  });
  // A status that cannot be read is not a clean one.
  assert.equal((await sync(`${repo}/absent`)).exitCode, 128);
});

test('an unsafe field never reaches a command', () => {
  const unsafe: NodeParityFixAction[] = [
    ...[
      '../.ssh/id',
      '.config/../../x',
      '/etc/passwd',
      '.config/a;id',
      '.config/$(id)',
      '-x/y',
    ].map((relativePath) => ({ ...copy, relativePath })),
    { ...copy, targetHost: '-oProxyCommand=id' },
    { ...copy, sourceHost: 'a b' },
    { ...corepack, binDir: 'relative/bin' },
    { ...skills, skillsDir: '~/../other' },
    { ...skills, sha: '--orphan' },
    { ...deploy, machine: '--refresh-cli' },
  ];
  for (const action of unsafe) {
    assert.throws(() => remoteCommands(action), /Refusing/, JSON.stringify(action));
    const plan = planNodeFixes([failing('x', action, action.machine)], LOCAL);
    assert.equal(plan.actions.length, 0);
    assert.equal(plan.manual.length, 1);
  }
});

test('the plan runs deploys last and leaves manual items and their hints to the operator', () => {
  const plan = planNodeFixes(
    [
      failing('capture-helper', deploy),
      failing('claude-auth', 'signing in to Claude is interactive'),
      failing('litellm-key', copy),
      passing('models-json'),
    ],
    LOCAL,
  );
  assert.deepEqual(
    plan.actions.map(({ check }) => check),
    ['litellm-key', 'capture-helper'],
  );
  assert.equal(plan.actions[1]?.command, 'farmslot node deploy b --instance dev');
  assert.deepEqual(
    plan.manual.map(({ check, reason, hint }) => [check, reason, hint]),
    [['claude-auth', 'signing in to Claude is interactive', 'hint for claude-auth']],
  );
});

test('a loopback pool host is only used on the gateway machine itself', () => {
  const checks = [failing('litellm-key', { ...copy, sourceHost: 'localhost' })];
  assert.equal(planNodeFixes(checks, LOCAL).actions.length, 1);
  const remote = planNodeFixes(checks, { gatewayIsLocal: false });
  assert.equal(remote.actions.length, 0);
  assert.match(remote.manual[0]?.reason ?? '', /run this on the gateway host/);
});

test('--machine keeps only that node, and an unprobed node is not reported as matching', () => {
  const both = failing('litellm-key', copy);
  both.fixes?.push({ machine: 'c', detail: 'c: missing', hint: 'fix c', manualReason: 'no' });
  const probe = failing('probe:c', 'the node could not be checked', 'c');
  const all = section(
    [probe, both, failing('models-json', { ...copy, machine: 'b' })],
    ['a', 'b', 'c'],
  );
  assert.deepEqual(parityView(all, 'a').summary, { ok: 2, warn: 0, fail: 0 });
  const b = parityView(all, 'b');
  assert.deepEqual(
    b.checks.flatMap(({ fixes }) => fixes?.map(({ machine }) => machine) ?? []),
    ['b', 'b'],
  );
  assert.deepEqual(
    parityView(all, 'c').checks.map(({ id }) => id),
    ['probe:c'],
  );
});

test('a gateway without per-node fixes is refused instead of running its hint text', () => {
  const { fixes: _, ...legacy } = failing('litellm-key', copy);
  assert.throws(() => parityView({ ...section([legacy]), machines: undefined }), /does not say/);
  assert.throws(() => parityView(section([legacy])), /does not say/);
});

test('--dry-run changes nothing and reports the whole plan', async () => {
  const h = harness([section([failing('litellm-key', copy), failing('claude-auth', 'manual')])]);
  const report = await fixNodes({ ...OPTIONS, dryRun: true, deployGateway: 'prod' }, h.deps);
  assert.deepEqual(h.effects, []);
  assert.equal(h.calls(), 1);
  assert.deepEqual([report.ok, report.dryRun, report.after], [false, true, null]);
  assert.equal(report.plan.gatewayDeploy, 'farmslot gateway deploy --instance prod');
  assert.equal(report.plan.actions.length, 1);
  assert.equal(report.skipped.length, 1);
  assert.match(h.said(), /Plan: 2 action\(s\)[\s\S]*scp [\s\S]*Left to you: 1/);
});

test('a declined prompt changes nothing and fails', async () => {
  const h = harness([section([failing('litellm-key', copy)])], { confirm: async () => false });
  const report = await fixNodes({ ...OPTIONS, yes: false }, h.deps);
  assert.deepEqual(h.effects, []);
  assert.deepEqual([report.ok, report.cancelled], [false, true]);
});

test('a failed step is recorded, the others still run and the recheck decides', async () => {
  const before = section([
    failing('litellm-key', copy),
    failing('yarn:X', corepack),
    failing('capture-helper', deploy),
  ]);
  const effects: string[] = [];
  const h = harness([before, section([failing('litellm-key', copy), passing('yarn:X')])], {
    run: async (command, args) => {
      effects.push(`${command} ${args.at(-1)}`);
      return command === 'scp'
        ? { exitCode: 1, stderr: 'SECRET-VALUE leaked by a tool' }
        : { exitCode: 0, stderr: '' };
    },
    deployNode: async () => Promise.reject(new Error('gateway said no')),
  });
  const report = await fixNodes({ ...OPTIONS, deployGateway: 'prod' }, h.deps);
  assert.equal(effects.length, 4);
  assert.deepEqual(h.effects, ['gateway deploy prod']);
  assert.deepEqual(
    report.applied.map(({ check }) => check),
    ['yarn:X', 'gateway-deploy'],
  );
  assert.deepEqual(
    report.failed.map(({ check, exitCode, error }) => [check, exitCode, error]),
    [
      ['litellm-key', 1, 'scp exited 1: output withheld for a secret file'],
      ['capture-helper', null, 'gateway said no'],
    ],
  );
  assert.equal(report.ok, false);
  assert.deepEqual(
    report.remaining.map(({ check, reason }) => [check, reason]),
    [['litellm-key', 'still different after the fix']],
  );
  assert.doesNotMatch(JSON.stringify(report) + h.said(), /SECRET-VALUE/);
});

test('a clean recheck passes, but not when the gateway deploy failed', async () => {
  const sections = [section([failing('yarn:X', corepack)]), section([passing('yarn:X')])];
  assert.equal((await fixNodes(OPTIONS, harness(sections).deps)).ok, true);
  const h = harness(sections, {
    deployGateway: async () => ({
      exitCode: 1,
      stderr: 'building\ncannot read https://me:tok@example.com/x.git?sig=s\n',
    }),
  });
  const report = await fixNodes({ ...OPTIONS, deployGateway: 'prod' }, h.deps);
  assert.equal(report.ok, false);
  assert.equal(report.failed[0]?.error, 'gateway deploy exited 1: cannot read <url>');
});

test('a deployed node must reconnect before the nodes count as matching', async () => {
  const before = section([failing('capture-helper', deploy)]);
  const gone = section([passing('capture-helper')], ['a']);
  const back = section([passing('capture-helper')]);
  const dropped = new GatewayConnectionError('closed');
  const h = harness([before, gone, dropped, back]);
  assert.equal((await fixNodes(OPTIONS, h.deps)).ok, true);
  assert.equal(h.calls(), 4);

  // The same wait applies when only that node is in scope.
  const scoped = harness([before, gone, back], {}, 'b');
  assert.equal((await fixNodes({ ...OPTIONS, machine: 'b' }, scoped.deps)).ok, true);
  assert.deepEqual(scoped.effects, ['deploy b dev']);

  const never = await fixNodes(OPTIONS, harness([before, gone]).deps);
  assert.equal(never.ok, false);
  assert.match(never.after?.checks[0]?.detail ?? '', /has not come back/);
});

test('a scoped recheck waits for the nodes its machine is compared with', async () => {
  const before = section([failing('yarn:X', corepack)], ['a', 'b']);
  // Only b is back: compared with itself it matches.
  const alone = section([passing('yarn:X')], ['b']);
  const all = section([failing('yarn:X', corepack)], ['a', 'b']);
  const options: NodeFixOptions = { ...OPTIONS, deployGateway: 'prod', machine: 'b' };
  const back = await fixNodes(options, harness([before, alone, all], {}, 'b').deps);
  assert.deepEqual([back.ok, back.after?.summary.fail], [false, 1]);
  const never = await fixNodes(options, harness([before, alone], {}, 'b').deps);
  assert.deepEqual([never.ok, never.after?.checks[0]?.id], [false, 'probe:a']);
});

test('an unknown machine is an error, not a node without differences', async () => {
  const h = harness([section([failing('yarn:X', corepack)])], {}, 'nope');
  await assert.rejects(fixNodes({ ...OPTIONS, machine: 'nope' }, h.deps), /is named nope/);
  assert.deepEqual(h.effects, []);
});

test('applied steps are still reported when the nodes cannot be compared again', async () => {
  const h = harness([section([failing('yarn:X', corepack)]), new Error('gateway broke')]);
  const report = await fixNodes(OPTIONS, h.deps);
  assert.deepEqual([report.ok, report.after, report.recheckError], [false, null, 'gateway broke']);
  assert.equal(report.applied.length, 1);
});

test('a gateway deploy targets the installed instance that serves the port', async () => {
  const service = (instance: 'prod' | 'dev', port: number, serves = true) => ({
    instance,
    definition: () => ({ port }),
    servesAll: async () => serves,
  });
  const services = [service('prod', 7001), service('dev', 7002)];
  assert.equal(await gatewayInstanceOn(7002, services), 'dev');
  assert.equal(await gatewayInstanceOn(7003, services), null);
  assert.equal(await gatewayInstanceOn(7001, [service('prod', 7001, false)]), null);
});

test('a process reports its exit code and stderr, and a missing program fails', async () => {
  const script = 'console.log("stdout-text"); console.error("why"); process.exit(3)';
  assert.deepEqual(await runProcess(process.execPath, ['-e', script]), {
    exitCode: 3,
    stderr: 'why\n',
  });
  const timers = () => process.getActiveResourcesInfo().filter((type) => type === 'Timeout').length;
  const before = timers();
  assert.equal((await runProcess('/nonexistent/tool', [])).exitCode, null);
  assert.equal(timers(), before, 'the time limit of a program that never started is cleared');
  const endless = ['-e', 'setInterval(() => {}, 1000)'];
  assert.equal((await runProcess(process.execPath, endless, 50)).exitCode, null);
});

test('flags that do not belong together are refused before the gateway is called', async (t) => {
  const refusal = async (...args: string[]) => {
    let stdout = '';
    const output = new OutputContext(true);
    t.mock.method(output, 'writeJson', (data: unknown) => {
      stdout += JSON.stringify(data);
    });
    const exitCode = process.exitCode;
    const program = new Command().option('--json').option('--url <url>').option('--gateway <name>');
    let handled: boolean | undefined;
    nodeParityOptions(program.command('doctor').argument('[checkout]'))
      .option('--fix')
      .option('--live')
      .action(async (_checkout, _options, cmd: Command) => {
        handled = await handledNodeParity(cmd, output);
      });
    try {
      await program.parseAsync(['node', 'farmslot', '--json', ...args]);
    } finally {
      process.exitCode = exitCode;
    }
    return handled ? (JSON.parse(stdout).error as { code: string; message: string }) : null;
  };
  assert.equal(await refusal('doctor'), null);
  assert.equal(await refusal('doctor', '--fix'), null);
  assert.equal((await refusal('doctor', '--nodes', '--fix'))?.code, 'CONFIRMATION_REQUIRED');
  assert.match((await refusal('doctor', '--yes'))?.message ?? '', /require --nodes/);
  assert.match(
    (await refusal('doctor', '--nodes', '--yes'))?.message ?? '',
    /--yes requires --fix/,
  );
  assert.match((await refusal('doctor', '--nodes', '--live'))?.message ?? '', /without a checkout/);
  assert.match((await refusal('doctor', '--nodes', 'x'))?.message ?? '', /without a checkout/);
  assert.match((await refusal('doctor', '--nodes', '--machine', ''))?.message ?? '', /is empty/);
  const remote = [
    '--url',
    'ws://user:pw@gateway.example:1/?token=tk',
    'doctor',
    '--nodes',
    '--fix',
    '--yes',
  ];
  const message = (await refusal(...remote, '--deploy-gateway'))?.message ?? '';
  assert.match(message, /gateway\.example:1 is not one/);
  assert.doesNotMatch(message, /pw|tk/);
});

test('the CLI revision check warns only on evidence that this CLI is older', (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'cli-revision-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, 'repo');
  const git = (...args: string[]) =>
    execFileSync(
      'git',
      [
        ...['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid'],
        ...['-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', '-C', repo, ...args],
      ],
      { encoding: 'utf8', stdio: 'pipe' },
    ).trim();
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
  let commits = 0;
  const commit = () => {
    git('commit', '-q', '--allow-empty', '-m', `test: fixture ${commits++}`);
    return git('rev-parse', 'HEAD');
  };
  const [older, newer] = [commit(), commit()];
  const gatewayBuiltAt = '2026-12-20T00:00:00.000Z';
  const listing = (gatewayBuildSha?: string): NodesListResult => ({
    nodes: [],
    gatewayProtocolVersion: PROTOCOL_VERSION,
    gatewayRuntimeVersion: RUNTIME_VERSION,
    gatewayBuildSha,
    gatewayBuiltAt,
  });
  /** A snapshot as deploy-node.sh installs it: its revision, and when it was installed. */
  const snapshot = (sha: string, installed: string) => {
    const file = path.join(root, 'DEPLOYED-REVISION.json');
    writeFileSync(file, JSON.stringify({ sha }));
    utimesSync(file, new Date(installed), new Date(installed));
    return localCliBuild(root);
  };
  const before = '2026-12-19T00:00:00.000Z';
  const after = '2026-12-21T00:00:00.000Z';
  const hint = 'run: bash scripts/deploy-node.sh box --cli-only';

  /** [warn, detail before the builds] per peer. */
  const checks = (list: NodesListResult, cli: LocalCliBuild, history = repo) =>
    cliRevisionChecks(list, cli, 'box', [history]).map(({ ok, warn, detail, hint: fix }) => {
      assert.equal(ok, true, 'never fails the doctor');
      assert.equal(fix, warn ? hint : undefined);
      return [warn === true, detail?.split(/ \(| · /)[0]];
    });
  const behind = [true, 'the CLI is behind the gateway'];
  assert.deepEqual(checks(listing(newer), snapshot(older, after)), [behind]);
  assert.deepEqual(checks(listing(newer), snapshot(newer, before)), [[false, 'CLI current']]);
  assert.deepEqual(checks(listing(older), snapshot(newer, before)), [[false, 'CLI ahead']]);

  // Neither of two diverged builds is older than the other.
  git('checkout', '-q', '--detach', older);
  const sibling = commit();
  assert.deepEqual(checks(listing(newer), snapshot(sibling, before)), [[false, 'CLI diverged']]);

  // No history here holds both commits, as on a machine without a checkout: say what is known.
  assert.deepEqual(checks(listing(newer), snapshot(older, before), root), [
    [true, 'the CLI is another build, installed before the gateway was built'],
  ]);
  assert.deepEqual(checks(listing(newer), snapshot(older, after), root), [[false, 'CLI unknown']]);
  assert.deepEqual(checks(listing(), snapshot(older, before)), [[false, 'CLI unknown']]);

  // This machine's node is compared on its own: neither peer hides the other.
  const withNode = (gatewaySha: string | undefined, buildSha: string): NodesListResult => ({
    ...listing(gatewaySha),
    nodes: [
      {
        machine: 'box',
        pid: 1,
        connectedAt: after,
        protocolVersion: PROTOCOL_VERSION,
        runtimeVersion: RUNTIME_VERSION,
        buildSha,
      },
    ],
  });
  assert.deepEqual(checks(withNode(older, newer), snapshot(older, before)), [
    [false, 'CLI current'],
    [true, 'the CLI is behind the node box'],
  ]);
  assert.deepEqual(
    checks(
      { ...withNode(undefined, older), gatewayRuntimeVersion: '999.0.0' },
      snapshot(older, before),
    ),
    [behind, [false, 'CLI current']],
  );

  // An older release lags whatever the builds say, and a CLI deploy does not update a checkout.
  const [release] = cliRevisionChecks(
    listing(newer),
    { ...snapshot(newer, after), protocolVersion: '0.1.0', checkout: '/src/farmslot' },
    'box',
    [repo],
  );
  assert.equal(release?.warn, true);
  assert.equal(release?.hint, 'update the checkout this CLI runs from: /src/farmslot');
});
