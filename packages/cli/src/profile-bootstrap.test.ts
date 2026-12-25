import assert from 'node:assert/strict';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { NativeSessionClient } from '@farmslot/agent-runtime/native/client';
import { routeNativeProfile } from '@farmslot/agent-runtime/native/profile-service';
import { Methods } from '@farmslot/protocol';

import {
  bootstrapProfiles,
  formatProfileBootstrap,
  type ProfileBootstrapOptions,
} from './profile-bootstrap.js';

const SECRET = 'sk-ant-oat01-must-never-appear';
const EMAIL = 'seat-owner@example.test';
const DEFAULTS: ProfileBootstrapOptions = {
  runners: ['claude', 'codex'],
  label: 'backup',
};

function mode(file: string): number {
  return statSync(file).mode & 0o777;
}

/** A farm of nodes that all run this process's real profile service over one temp node home. */
async function farm(
  t: test.TestContext,
  body: (fixture: {
    home: string;
    call: <T>(method: string, params?: unknown) => Promise<T>;
    failing: Set<string>;
  }) => Promise<void>,
): Promise<void> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'profile-bootstrap-')));
  const bin = join(root, 'bin');
  mkdirSync(bin);
  // The runner reports an identity and, as a broken one might, prints its token.
  writeFileSync(
    join(bin, 'claude'),
    `#!/bin/sh
case "$*" in
  *--version*) echo '2.1.0 (Claude Code)';;
  *) echo '{"loggedIn":true,"authMethod":"claude.ai","email":"${EMAIL}","token":"${SECRET}"}';;
esac
`,
  );
  chmodSync(join(bin, 'claude'), 0o755);
  const saved = { ...process.env };
  Object.assign(process.env, {
    HOME: root,
    FARMSLOT_HOME: join(root, 'farm'),
    PATH: `${bin}:/usr/bin:/bin`,
    CLAUDE_CODE_OAUTH_TOKEN: SECRET,
    OPENAI_API_KEY: SECRET,
  });
  delete process.env.CODEX_HOME;
  delete process.env.CLAUDE_CONFIG_DIR;
  t.after(() => {
    process.env = saved;
    rmSync(root, { recursive: true, force: true });
  });
  const failing = new Set<string>();
  const call = async <T>(method: string, params: unknown = {}): Promise<T> => {
    const values = { ...(params as Record<string, unknown>) };
    let result: unknown;
    if (method === Methods.NATIVE_SESSION_CATALOG)
      result = {
        runners: [],
        contexts: [{ cwd: root, label: 's1', slotId: 's1', executionNodeId: 'local' }],
        executionNodes: [
          { executionNodeId: 'local', label: 'local' },
          { executionNodeId: 'node-b', label: 'node-b' },
          { executionNodeId: 'offline', label: 'offline', unavailableReason: 'disconnected' },
        ],
      };
    else if (method === Methods.FLEET_STATUS)
      result = { slots: [{ slot: 's1', machine: 'gateway-host' }] };
    else if (failing.has(String(values.executionNodeId))) throw new Error('node went away');
    else result = await routeNativeProfile(manager, 'owner', method, values);
    return result as T;
  };
  const manager = new NativeSessionClient(join(root, 'sessions'), 'local');
  await body({ home: root, call, failing });
}

function filesUnder(directory: string): string[] {
  return readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name));
}

test('bootstrap creates private directories outside the standard roots and leaks no secret', async (t) => {
  await farm(t, async ({ home, call }) => {
    const report = await bootstrapProfiles(call, {
      ...DEFAULTS,
      machine: 'local',
      scope: 'work',
      failoverPriority: 2,
    });
    assert.deepEqual(
      report.rows.map(({ profileId, outcome, error }) => ({ profileId, outcome, error })),
      [
        { profileId: 'claude-backup', outcome: 'created', error: undefined },
        { profileId: 'codex-backup', outcome: 'created', error: undefined },
      ],
    );
    const file = filesUnder(join(home, 'farm')).find((path) =>
      path.endsWith('provider-accounts.json'),
    )!;
    assert.equal(mode(file), 0o600);
    const registered = JSON.parse(readFileSync(file, 'utf8')).nativeProfiles;
    assert.equal(registered['codex-backup'].authOverlay, true);
    assert.equal(registered['claude-backup'].authOverlay, undefined);
    for (const row of report.rows) {
      assert.equal(mode(row.directory!), 0o700);
      assert.equal(registered[row.profileId].scope, 'work');
      assert.equal(registered[row.profileId].failoverPriority, 2);
      for (const standard of ['.claude', '.codex'])
        assert.ok(!row.directory!.startsWith(join(home, standard)));
    }
    const text = formatProfileBootstrap(report);
    assert.match(text, /'codex' 'login'/);
    assert.match(text, /keys-run CODEX_API_KEY=<stored-key-name> -- env CODEX_HOME=/);
    const written = filesUnder(join(home, 'farm')).map((path) => readFileSync(path, 'utf8'));
    for (const output of [JSON.stringify(report), text, ...written]) {
      assert.ok(!output.includes(SECRET));
      assert.ok(!output.includes(EMAIL));
    }
  });
});

test('a second bootstrap keeps the registration, restores private modes and refuses a new scope', async (t) => {
  await farm(t, async ({ call }) => {
    const options = { ...DEFAULTS, runners: ['claude'], machine: 'gateway-host' };
    const [first] = (await bootstrapProfiles(call, options)).rows;
    assert.equal(first!.executionNodeId, 'local');
    assert.equal(first!.login, 'authenticated');
    assert.equal(first!.loginCommand, undefined);
    const credentials = join(first!.directory!, '.credentials.json');
    writeFileSync(credentials, '{}');
    chmodSync(credentials, 0o644);
    chmodSync(first!.directory!, 0o755);
    const [second] = (await bootstrapProfiles(call, options)).rows;
    assert.equal(second!.outcome, 'existing');
    assert.equal(mode(second!.directory!), 0o700);
    assert.equal(mode(credentials), 0o600);
    const [changed] = (await bootstrapProfiles(call, { ...options, scope: 'org' })).rows;
    assert.equal(changed!.outcome, 'failed');
    assert.match(changed!.error!, /already registered with a different scope/);
  });
});

test('every connected node is set up, and one failing node does not stop the others', async (t) => {
  await farm(t, async ({ call, failing }) => {
    failing.add('node-b');
    const report = await bootstrapProfiles(call, {
      ...DEFAULTS,
      runners: ['claude'],
      allNodes: true,
    });
    assert.deepEqual(
      report.rows.map(({ executionNodeId, outcome }) => [executionNodeId, outcome]),
      [
        ['local', 'created'],
        ['node-b', 'failed'],
      ],
    );
    assert.equal(report.rows[1]!.error, 'node went away');
    assert.ok(existsSync(report.rows[0]!.directory!));
  });
});

test('the target must be one connected machine or all nodes', async (t) => {
  await farm(t, async ({ call }) => {
    await assert.rejects(bootstrapProfiles(call, DEFAULTS), /either --all-nodes or --machine/);
    await assert.rejects(
      bootstrapProfiles(call, { ...DEFAULTS, allNodes: true, machine: 'local' }),
      /either --all-nodes or --machine/,
    );
    await assert.rejects(
      bootstrapProfiles(call, { ...DEFAULTS, machine: 'offline' }),
      /not a connected node/,
    );
  });
});
