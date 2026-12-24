// ADR-084 slice 4, end to end: a real gateway, a real node with its own home, the checkout's CLI and
// the real Command Center for a member and an administrator. ssh, scp and rsync are replaced on the
// gateway's PATH by a script that writes down every start. Run it from the repository root:
//   node --import tsx scripts/runner-validation/gateway/member-machines.mts
// GITHUB_IDENTITY_PROOF_OUTPUT keeps screenshots, logs and results.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import WebSocket from 'ws';

import {
  isRecord,
  type MemberNodeListResult,
  Methods,
  type NativeSessionInfo,
  type NativeSessionListResult,
} from '@farmslot/protocol';

import {
  click,
  dismissNews,
  openBrowser,
  read,
  shot,
  shows,
  startChrome,
  type,
} from './github-identity/browser.mjs';
import { bindOrganization, existingStore } from './github-identity/setup.mjs';
import {
  anonymous,
  children,
  cli,
  client,
  env,
  farm,
  github,
  output,
  pass,
  refusal,
  results,
  root,
  source,
  startCommandCenter,
  startGateway,
  stop,
  tokenOf,
  until,
} from './github-identity/stack.mjs';

import {
  CAM,
  DAN,
  MACHINE,
  url,
  laptop,
  laptopHome,
  poolFile,
  lastEnrollment,
  replaceRemoteShells,
  sshStarts,
  gitHubToken,
  rawNode,
  joinRaw,
  startLaptopNode,
  enrolled,
  assertGone,
} from './member-machines/machines.mjs';
import { proveEndings } from './member-machines/endings.mjs';

async function prove() {
  const bin = replaceRemoteShells();
  const { people, secrets } = await existingStore();
  await bindOrganization();
  github.addUser(CAM, 'cam-gh');
  github.addUser(DAN, 'dan-gh');
  // An operator's machine that only SSH reaches: it shows that the log sees SSH starts.
  fs.writeFileSync(
    poolFile('opbox'),
    JSON.stringify({
      machine: 'opbox',
      project: 'app',
      platform: 'cli',
      os: 'linux',
      host: 'opbox.invalid',
      ssh_user: 'op',
      review_workspaces: { max_concurrent: 0 },
      slots: [{ id: 'opbox-1', project: 'app', repo: '/srv/app', session: 'opbox-1' }],
    }),
  );
  const gatewayEnv = { PATH: `${bin}:${process.env.PATH}` };
  const gateway = await startGateway(gatewayEnv);
  const server = await startCommandCenter();
  try {
    await startChrome();
    const cam = await openBrowser();
    await shows(cam, "return !!id('github-sign-in')", 'GitHub offered');
    github.signedInAs = CAM;
    await click(cam, "id('github-sign-in')");
    await shows(cam, "return !!id('member-tab-prs')", 'the member workspace');

    // ── Join ──
    await click(cam, "id('member-tab-machines')");
    await type(cam, "id('member-machine-label')", 'mbp');
    await type(cam, "id('member-machine-checkouts')", 'app ~/dev/app');
    await click(cam, "id('member-machine-add')");
    await shows(cam, "return !!id('member-machine-code-value')", 'a code');
    await shot(cam, 'add-my-machine');
    const code = String(await read(cam, "return id('member-machine-code-value').textContent"));
    const joinEnv = { HOME: laptop, FARMSLOT_HOME: '', FARMSLOT_ROOT: '' };
    fs.mkdirSync(laptop, { recursive: true });
    const plain = await cli(['node', 'join', 'ws://gateway.example'], joinEnv, undefined, code);
    assert.equal(plain.code, 1);
    assert.match(plain.stderr + plain.stdout, /wss:/u);
    const proxied = new WebSocket(url, { headers: { 'x-forwarded-for': '203.0.113.9' } });
    await new Promise((resolve) => proxied.once('open', resolve));
    const unprotected = new Promise<string>((resolve) =>
      proxied.on('message', (data) => resolve(data.toString())),
    );
    proxied.send(
      JSON.stringify({
        type: 'req',
        id: '1',
        method: Methods.NODE_ENROLLMENT_REDEEM,
        params: { code, os: 'linux', homeDir: '/home/x' },
      }),
    );
    assert.match(await unprotected, /TRANSPORT_NOT_PROTECTED/u);
    proxied.close();
    const joined = await cli(
      ['node', 'join', url, '--home', laptopHome, '--no-service'],
      joinEnv,
      undefined,
      `${code}\n`,
    );
    assert.equal(joined.code, 0, joined.stderr);
    const credentialPath = path.join(laptopHome, 'member-node/credential');
    const credential = fs.readFileSync(credentialPath, 'utf8').trim();
    assert.equal(fs.statSync(credentialPath).mode & 0o777, 0o600);
    assert.ok(!(joined.stdout + joined.stderr).includes(credential), 'the credential is not shown');
    const membership = JSON.parse(
      fs.readFileSync(path.join(laptopHome, 'member-node/enrollment.json'), 'utf8'),
    );
    assert.deepEqual(membership, {
      machine: MACHINE,
      gatewayUrl: url,
      ownerPrincipalId: `gh-${CAM}`,
    });
    const service = execFileSync(
      'bash',
      [
        'scripts/deploy-node.sh',
        execFileSync('hostname', ['-s'], { encoding: 'utf8' }).trim(),
      ].concat(['--home', laptopHome, '--dry-run']),
      { cwd: source, encoding: 'utf8', env: { ...process.env, HOME: laptop } },
    );
    assert.match(service, new RegExp(`member machine ${MACHINE} via ${url}`, 'u'));
    assert.match(service, new RegExp(`<string>gh-${CAM}</string>`, 'u'));
    assert.match(service, /PLIST_NAME='com\.farmslot\.node\.member-/u);
    assert.doesNotMatch(service, /sync pool|sync projects/u);
    assert.equal(
      await refusal(
        anonymous().call(Methods.NODE_ENROLLMENT_REDEEM, { code, os: 'linux', homeDir: '/home/x' }),
      ),
      'PAIRING_FAILED',
    );
    pass('1a a clean second machine joins with a code typed at the prompt', {
      machine: MACHINE,
      codeWorksOnce: true,
      unprotectedTransport: 'TRANSPORT_NOT_PROTECTED',
    });

    // ── Pending ──
    let laptopNode = startLaptopNode(`gh-${CAM}`);
    const admin = await client((await tokenOf({ credential: secrets.root }))?.accessToken ?? '');
    const waiting = await until(async () => {
      const entry = await enrolled(admin, MACHINE);
      return entry?.state === 'pending' && entry.online ? entry : null;
    }, 'the machine waits');
    assert.equal(waiting.owner.login, 'cam-gh');
    assert.deepEqual(waiting.checkouts, [{ project: 'app', path: path.join(laptop, 'dev/app') }]);
    assert.ok(waiting.runtimeVersion);
    assert.ok(!fs.existsSync(poolFile(MACHINE)), 'no pool file before approval');
    const camClient = await client(await gitHubToken(CAM));
    const danClient = await client(await gitHubToken(DAN));
    const probe = await joinRaw(camClient, 'probe');
    // It comes back once: a machine that already waits is held like a new one.
    (await rawNode(probe.machine, probe.credential)).close();
    await until(
      async () => (await enrolled(admin, probe.machine))?.online === false,
      'the probe is offline',
    );
    const silent = await rawNode(probe.machine, probe.credential);
    // What the fleet does to a registered node: refreshes, chats, commands, and false reports back.
    silent.send({
      type: 'event',
      event: 'node.metrics',
      payload: { machine: probe.machine, cpuPercent: 99, timestamp: new Date().toISOString() },
    });
    await admin.call(Methods.FLEET_REFRESH, {}).catch(() => undefined);
    const pendingChat = await refusal(
      camClient.call('native.session.create', {
        executionNodeId: probe.machine,
        runner: 'claude',
        cwd: '/tmp',
        name: 'x',
      }),
    );
    assert.notEqual(pendingChat, 'accepted');
    await delay(5_000);
    assert.deepEqual(silent.commands, [], 'the gateway sent the waiting machine nothing');
    const { nodes } = await admin.call<{ nodes: Array<{ machine: string }> }>(
      Methods.NODES_LIST,
      {},
    );
    assert.ok(!nodes.some(({ machine }) => [probe.machine, MACHINE].includes(machine)));
    const health = await admin.call<{ machines: Record<string, unknown> }>(
      Methods.NODE_HEALTH_ALL,
      {},
    );
    assert.ok(!JSON.stringify(health).includes(probe.machine), 'its metrics were dropped');
    pass('3 a pending node receives no command and is in no registry', { chat: pendingChat });

    // ── Refusal ──
    await admin.call(Methods.NODE_ENROLLMENT_REVOKE, { machine: probe.machine });
    await silent.closed;
    pass('refusal closes the machine and its credential', {
      ...(await assertGone(probe.machine, probe.credential, probe.code)),
    });

    // ── Approval, in the page ──
    assert.equal(
      await refusal(camClient.call(Methods.NODE_ENROLLMENT_APPROVE, { machine: MACHINE })),
      'AUTH_FORBIDDEN',
    );
    const owner = await openBrowser();
    await shows(owner, "return !!css('.auth-secret')", 'sign-in');
    await type(owner, "css('.auth-secret')", secrets.root);
    await click(owner, "css('.auth-submit[type=submit]')");
    await shows(owner, "return !!css('.fa-main')", 'signed-in shell');
    await dismissNews(owner);
    await owner.page.evaluate("location.hash='#fleet'");
    await shows(owner, "return !!id('enrollment-approve')", 'the waiting machine');
    await shot(owner, 'approve-machine');
    await click(owner, "id('enrollment-approve')");
    await until(
      async () =>
        (await camClient.call<MemberNodeListResult>(Methods.MEMBER_NODE_LIST, {})).nodes.find(
          (node) => node.machine === MACHINE && node.online && !node.waiting,
        ),
      'the approved machine registers',
      60_000,
    );
    await shows(owner, "return id('enrollment')?.textContent.includes('Approved')", 'approved');
    await shot(owner, 'approved-machine');
    const pool = JSON.parse(fs.readFileSync(poolFile(MACHINE), 'utf8'));
    assert.equal(pool.review_workspaces.max_concurrent, 0);
    assert.deepEqual(
      pool.slots.map(({ id, enabled }: { id: string; enabled: boolean }) => [id, enabled]),
      [[`${MACHINE}-1`, false]],
    );
    assert.equal(pool.registration.owner.principalId, `gh-${CAM}`);
    assert.match(pool.host, /\.invalid$/u);
    pass('1b an administrator approves it, and the gateway writes a link-only pool', {
      host: pool.host,
      registration: pool.registration,
    });

    // ── The owner's chat, and nobody else's ──
    const work = path.join(laptop, 'dev/app');
    fs.mkdirSync(work, { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: work });
    const chat = {
      executionNodeId: MACHINE,
      runner: 'claude',
      cwd: work,
      name: 'On my own machine',
    };
    const session = await until(
      () =>
        camClient
          .call<{ session: NativeSessionInfo }>('native.session.create', chat)
          .then((created) => created.session)
          .catch((error: unknown) => {
            console.log(`chat not ready: ${String(error)}`);
            return null;
          }),
      'the owner opens a chat',
      60_000,
    );
    await camClient.call('native.session.send', {
      executionNodeId: MACHINE,
      sessionId: session.id,
      commandId: randomUUID(),
      text: 'Hello from my laptop [short]',
    });
    const answered = await until(async () => {
      const { sessions } = await camClient.call<NativeSessionListResult>('native.session.list', {});
      const mine = sessions.find(({ id }) => id === session.id);
      return mine?.state === 'idle' && mine.nativeSessionHasInput ? mine : null;
    }, 'the chat answers');
    await cam.page.evaluate("location.hash='#native'");
    await shows(
      cam,
      `return all.some(e=>shown(e)&&e.textContent.trim()===${JSON.stringify(work)})`,
      'the page starts chats in the real folder',
    );
    await click(cam, "id('native-session-select')?.shadowRoot.querySelector('button')");
    await shows(
      cam,
      "return all.some(e=>shown(e)&&e.tagName==='BUTTON'&&e.textContent.includes('On my own machine'))",
      'the chat in the page',
    );
    await shot(cam, 'owner-chat');
    const others: Record<string, unknown> = {};
    for (const [name, other] of [
      ['administrator', admin],
      ['another member', danClient],
    ] as const) {
      const list = await other
        .call<NativeSessionListResult>('native.session.list', {})
        .catch(() => ({ sessions: [], unavailableExecutionNodes: [] }));
      assert.ok(!JSON.stringify(list).includes(MACHINE), `${name} does not see the machine`);
      others[name] = {
        create: await refusal(other.call('native.session.create', chat)),
        read: await refusal(
          other.call('native.session.read', { executionNodeId: MACHINE, sessionId: session.id }),
        ),
        send: await refusal(
          other.call('native.session.send', {
            executionNodeId: MACHINE,
            sessionId: session.id,
            commandId: randomUUID(),
            text: 'x',
          }),
        ),
      };
      assert.ok(!JSON.stringify(others[name]).includes('accepted'), JSON.stringify(others));
    }
    const search = async (person: typeof admin, scope: object) =>
      JSON.stringify(
        await person.call(Methods.NATIVE_SESSION_SEARCH, { query: 'On my own machine', ...scope }),
      ).includes(session.id);
    await until(() => search(camClient, { executionNodeId: MACHINE }), 'the owner finds the chat');
    assert.equal(await search(admin, {}), false, 'an administrator does not find it');
    pass('1c its owner opens a chat there, and nobody else can', {
      executionNodeId: answered.executionNodeId,
      others,
    });

    // ── Farm work ──
    const slotId = `${MACHINE}-1`;
    const attempt = (method: string, params: unknown) =>
      admin.call(method, params).then(
        (value) => `accepted ${JSON.stringify(value)}`,
        (error: unknown) => `${isRecord(error) ? error.code : ''}: ${String(error)}`,
      );
    const farmWork = {
      claim: await attempt(Methods.SLOT_CLAIM_MANUAL, { slotId }),
      enable: await attempt(Methods.CONFIG_SLOT_UPDATE, { slotId, update: { enabled: true } }),
      replacePool: await attempt(Methods.CONFIG_POOL_UPDATE, {
        machine: MACHINE,
        content: JSON.stringify({ ...pool, registration: undefined, host: 'laptop.local' }),
      }),
      candidates: await attempt(Methods.DISPATCH_CANDIDATES, { project: 'app', flowType: 'dev' }),
    };
    // Even an edit on the gateway's own disk opens neither SSH, reviews nor the slot.
    fs.writeFileSync(
      poolFile(MACHINE),
      JSON.stringify({
        ...pool,
        host: 'laptop.example',
        ssh_user: 'cam',
        env: {},
        review_workspaces: { max_concurrent: 4 },
        slots: pool.slots.map((slot: object) => ({ ...slot, enabled: true, mode: 'dispatch' })),
      }),
    );
    const inGateway = execFileSync(
      process.execPath,
      [
        '--import',
        'tsx',
        path.join(source, 'scripts/runner-validation/fixtures/registered-machine-gates.mts'),
        MACHINE,
      ],
      {
        cwd: source,
        encoding: 'utf8',
        env: {
          ...env,
          ...gatewayEnv,
          TSX_TSCONFIG_PATH: path.join(source, 'services/gateway/tsconfig.json'),
        },
      },
    );
    const gates: Record<string, string> = JSON.parse(inGateway.trim().split('\n').at(-1) ?? '');
    fs.writeFileSync(poolFile(MACHINE), JSON.stringify(pool, null, 2));
    console.log(JSON.stringify({ farmWork, gates }, null, 2));
    assert.match(farmWork.claim, /MACHINE_OWNER_ONLY|member's own machine|disabled/iu);
    assert.match(farmWork.enable, /MACHINE_OWNER_ONLY/u);
    assert.match(farmWork.replacePool, /MACHINE_OWNER_ONLY/u);
    assert.ok(
      !farmWork.candidates.includes(`"${slotId}"`) || /disabled/u.test(farmWork.candidates),
    );
    for (const gate of ['claim', 'pickedSlot', 'validateSlot', 'review'])
      assert.match(gates[gate], /member's own machine/u, gate);
    for (const gate of ['ssh', 'terminal']) assert.match(gates[gate], /never over SSH/u, gate);
    pass('5 farm work aimed at the machine is refused', { ...farmWork, ...gates });

    // ── SSH ──
    const touch = async () => {
      await attempt(Methods.FLEET_REFRESH, {});
      await attempt(Methods.SLOT_REFRESH, { slotId });
      await attempt(Methods.SLOT_CHECK, { slotId });
      await attempt(Methods.SLOT_SHOW, { slotId });
      await attempt(Methods.SLOT_PREPARE, { slotId });
      await attempt(Methods.TERMINAL_SNAPSHOT, { slotId });
      await attempt(Methods.TERMINAL_SUBSCRIBE, { slotId, interactive: true, cols: 80, rows: 24 });
      await attempt(Methods.TMUX_LIST, { machine: MACHINE });
      await attempt(Methods.SLOT_REFRESH, { slotId: 'opbox-1' });
      await attempt(Methods.SLOT_CHECK, { slotId: 'opbox-1' });
      const terminal = { slotId: 'opbox-1', interactive: true, cols: 80, rows: 24 };
      await attempt(Methods.TERMINAL_SUBSCRIBE, terminal);
      await delay(3_000);
    };
    await touch();
    await stop(laptopNode);
    await until(async () => !(await enrolled(admin, MACHINE))?.online, 'the laptop is offline');
    await touch();
    const starts = sshStarts();
    assert.ok(
      starts.some((line) => line.includes('opbox.invalid')),
      'the log sees SSH to an operator machine',
    );
    assert.deepEqual(
      starts.filter((line) => line.includes(MACHINE) || line.includes('link-only')),
      [],
    );
    pass('2 no SSH process starts for the registered node, online or offline', {
      operatorMachineStarts: starts.length,
      registeredMachineStarts: 0,
    });
    laptopNode = startLaptopNode(`gh-${CAM}`);
    await until(async () => (await enrolled(admin, MACHINE))?.online, 'the laptop returns');

    // ── Leave ──
    const left = await cli(['node', 'leave', '--home', laptopHome, '--no-service'], joinEnv);
    assert.equal(left.code, 0, left.stderr);
    const gone = await assertGone(MACHINE, credential, code);
    assert.ok(!fs.existsSync(path.join(laptopHome, 'member-node')));
    assert.notEqual(await refusal(camClient.call('native.session.create', chat)), 'accepted');
    assert.equal(lastEnrollment(MACHINE)?.endedBecause, 'left');
    await stop(laptopNode);
    pass('6a farmslot node leave cuts access and its credential cannot be used again', gone);

    await proveEndings(gateway, gatewayEnv, { admin, member: camClient, other: danClient });
    assert.deepEqual([...cam.errors, ...owner.errors], [], 'no page errors');
    assert.ok(people.root);
  } finally {
    await server.close();
  }
}

try {
  await prove();
  fs.writeFileSync(path.join(output, 'results.json'), JSON.stringify(results, null, 2));
  console.log(`PASS ${output}`);
} finally {
  for (const child of children.reverse()) await stop(child);
  await github.close();
  // The laptop's native host is its own process group.
  const left = execFileSync('ps', ['-axwwo', 'pid=,command='], { encoding: 'utf8' })
    .split('\n')
    .filter((line) => line.includes(root) && !line.includes('ps -axwwo'));
  for (const line of left) {
    const pid = Number(line.trim().split(/\s+/u)[0]);
    if (pid === process.pid) continue;
    try {
      process.kill(pid, 'SIGTERM');
    } catch (error) {
      // It exited after the list was read.
      if (!(error instanceof Error && 'code' in error && error.code === 'ESRCH')) throw error;
    }
  }
  if (process.env.GITHUB_IDENTITY_PROOF_OUTPUT) fs.rmSync(root, { recursive: true, force: true });
}
process.exit(0);
