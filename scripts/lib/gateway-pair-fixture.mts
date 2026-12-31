// Real gateways side by side, each with its own home, UI server and person to sign in as.
import assert from 'node:assert/strict';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { CredentialStoreRuntime, CredentialStoreWriter } from '@farmslot/credential-store';

import { startReviewInterfaceServers } from '../e2e-static-review-interface.mts';
import { freePort } from '../runner-validation/lib/isolated-stack.mts';

import { checkout } from './project-import-fixture.mts';
import { testGatewayIdentity } from './test-gateway-identity-source.mts';

export interface Gateway {
  url: string;
  uiUrl: string;
  token: string;
  servers: ReturnType<typeof startReviewInterfaceServers>;
}
/** Everything but what points at the operator's own farm or carries a credential. */
export function isolatedEnv(extra: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const kept = Object.entries(process.env).filter(
    ([key]) => !/^(FARMSLOT_|GATEWAY_|TSX_|VITE_|ELECTRON_)|_TOKEN$|_API_KEY$/.test(key),
  );
  return { ...Object.fromEntries(kept), ...extra };
}

/** A person's credential: signing in with it starts a device session bound to the page's key. */
function personToken(home: string): string {
  const writer = new CredentialStoreWriter(
    new CredentialStoreRuntime({ FARMSLOT_HOME: home }),
    true,
  );
  const person = writer.createPrincipal({ type: 'person', displayName: 'proof-owner' }, [
    { role: 'admin', scope: { kind: 'global' } },
  ]);
  return writer.issueCredential(person.id, 'gateway-switcher').secret;
}

/** Starts gateways under `root`, which the caller deletes after stopping them. */
export function realGateways(root: string) {
  const gateways: Gateway[] = [];
  async function startGateway(name: string): Promise<Gateway> {
    const home = path.join(root, name);
    const farm = path.join(home, 'farmslot');
    for (const directory of ['farmslot/pool', 'farmslot/projects', 'bin', 'user', 'logs'])
      mkdirSync(path.join(home, directory), { recursive: true });
    for (const directory of ['scripts', 'services', 'packages', 'schemas', 'node_modules'])
      symlinkSync(path.join(checkout, directory), path.join(farm, directory));
    writeFileSync(path.join(farm, 'CLAUDE.md'), '# Gateway switcher fixture\n');
    // No runner or GitHub client may do real work from here.
    for (const command of ['gh', 'claude', 'codex', 'cursor-agent', 'agent'])
      writeFileSync(path.join(home, 'bin', command), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
    const [port, uiPort] = [await freePort(), await freePort()];
    const url = `ws://127.0.0.1:${port}/ws`;
    testGatewayIdentity(path.join(home, 'home'), url);
    const token = personToken(path.join(home, 'home'));
    const servers = startReviewInterfaceServers({
      root: checkout,
      evidence: path.join(home, 'logs'),
      environment: isolatedEnv({
        PATH: `${path.join(home, 'bin')}:${process.env.PATH}`,
        HOME: path.join(home, 'user'),
        FARMSLOT_HOME: path.join(home, 'home'),
        FARMSLOT_ROOT: farm,
        FARMSLOT_RUNS_DIR: path.join(home, 'runs'),
        FARMSLOT_DISPATCH_QUEUE_FILE: path.join(home, 'queue.json'),
        FARMSLOT_BACKLOG_FILE: path.join(home, 'backlog.json'),
        FARMSLOT_WORK_GRAPH_DIR: path.join(home, 'graphs'),
        GATEWAY_HOST: '127.0.0.1',
        GATEWAY_PORT: String(port),
        VITE_PORT: String(uiPort),
        FARMSLOT_GATEWAY_PROFILE: 'proof',
        FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID: 'test-automation',
        FARMSLOT_DISABLE_ORCHESTRATION: '1',
        FARMSLOT_DISABLE_RUN_ENGINE_START: '1',
      }),
    });
    const gateway = { url, uiUrl: `http://127.0.0.1:${uiPort}`, token, servers };
    gateways.push(gateway);
    const answers = (address: string) =>
      // Refused until the server listens.
      fetch(address).then(
        () => true,
        () => false,
      );
    for (const deadline = Date.now() + 60_000; ; await delay(200)) {
      if ((await answers(gateway.uiUrl)) && (await answers(`http://127.0.0.1:${port}/health`)))
        break;
      const exited = [servers.gateway, servers.ui].some(({ exitCode }) => exitCode !== null);
      assert(!exited && Date.now() < deadline, `${name} did not start; see ${root}`);
    }
    return gateway;
  }
  return { gateways, startGateway };
}
