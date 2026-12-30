process.env.NODE_TEST_CONTEXT = '1';

import assert from 'node:assert/strict';
import { mkdtempSync, unlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import WebSocket from 'ws';

import {
  type CredentialIssueResult,
  type EventFrame,
  Events,
  type GatewayAuthConnectResult,
  Methods,
  NODE_FRAME_MAGIC,
  type PrincipalCreateResult,
  type ProjectConfig,
  type RequestFrame,
  type ResponseFrame,
  RUN_LIST_SUMMARY_REVISION,
} from '@farmslot/protocol';

await import('../runtime/mock-pty.test-support.js');
const { getNode } = await import('../fleet/machine-registry.js');
const { pairingCreate } = await import('../fleet/pairing.js');
const { createGatewayAuthRuntime, initializeGatewayIdentity } = await import('../security/auth.js');
const { broadcastEvent, createWebSocketServer } = await import('../server.js');
const { resolveWebhookWorkOriginator } = await import('../webhook.js');
const { resourceRevisions } = await import('../resources/revisions.js');

test('only an authenticated node can advertise exec cancellation', { timeout: 4000 }, async () => {
  const runtime = isolatedRuntime();
  const harness = await startServer(runtime);
  const machine = 'exec-cancel-auth-fixture';
  try {
    const ui = await connect(harness.url);
    await request(ui, Methods.AUTH_CONNECT, { clientKind: 'ui' });
    const denied = await request(ui, 'node.connect', { machine, pid: 1, execCancellation: true });
    assert.equal(denied.ok, false);
    assert.equal(getNode(machine), undefined);
    ui.close();
    await onceClose(ui);
    const node = await connect(harness.url);
    await request(node, Methods.AUTH_CONNECT, { clientKind: 'node' });
    const registered = await request(node, 'node.connect', {
      machine,
      pid: 1,
      execCancellation: true,
      nodeLink: { commands: 1, streams: 1, priority: 1, operations: ['file.write'] },
    });
    assert.equal(registered.ok, true);
    assert.equal(getNode(machine)?.execCancellation, true);
    assert.equal(getNode(machine)?.nodeLink?.priority, 1);
    node.close();
    await onceClose(node);
  } finally {
    await harness.close();
  }
});

test('authorization denial survives the response frame with a teaching Next action', async () => {
  const runtime = isolatedRuntime();
  const principal = runtime.writer.createPrincipal({ type: 'person', displayName: 'sam' }, [
    { role: 'operator', scope: { kind: 'global' } },
  ]);
  const issue = runtime.writer.issueCredential(principal.id, 'sam-laptop');
  const harness = await startServer(runtime);
  try {
    const ws = await connect(harness.url);
    const auth = await request(ws, Methods.AUTH_CONNECT, {
      clientKind: 'ui',
      token: await personAccess(runtime, issue.secret),
    });
    assert.equal(auth.ok, true);
    assert.deepEqual((auth.payload as { principal?: unknown }).principal, {
      id: principal.id,
      generation: 0,
      displayName: 'sam',
      subjectKind: 'person',
      roles: [{ role: 'operator', scope: { kind: 'global' } }],
    });

    const permitted = await request(ws, Methods.DISPATCH_QUEUE_LIST, {});
    assert.equal(permitted.ok, true);

    const privileged = await request(ws, Methods.DISPATCH_QUEUE_ADD, {});
    assert.equal(privileged.ok, false);
    assert.match(privileged.error?.message ?? '', /requires the admin role[\s\S]*principal 'sam'/u);
    assert.match(
      privileged.error?.userAction ?? '',
      /farmslot principal grant sam --role admin --scope global/u,
    );
    assert.doesNotMatch(privileged.error?.message ?? '', /owner/u);

    const unproven = await request(ws, Methods.BACKLOG_UPCOMING, {});
    assert.equal(unproven.ok, false);
    assert.match(unproven.error?.message ?? '', /not on the proven-conformant allowlist/u);
    assert.notEqual(unproven.error?.message, privileged.error?.message);
    ws.close();
    await onceClose(ws);
  } finally {
    await harness.close();
  }
});

test('auth.connect enforces node subject and returns all virtual and stored self summaries', async () => {
  const solo = isolatedRuntime();
  const soloHarness = await startServer(solo);
  try {
    const ui = await connect(soloHarness.url);
    const uiAuth = await request(ui, Methods.AUTH_CONNECT, { clientKind: 'ui' });
    const uiPrincipal = (uiAuth.payload as GatewayAuthConnectResult).principal;
    assert.equal(uiPrincipal?.id, 'local-admin');
    assert.equal(uiPrincipal?.subjectKind, 'person');
    ui.close();
    await onceClose(ui);

    const node = await connect(soloHarness.url);
    const nodeAuth = await request(node, Methods.AUTH_CONNECT, { clientKind: 'node' });
    const nodePrincipal = (nodeAuth.payload as GatewayAuthConnectResult).principal;
    assert.equal(nodePrincipal?.id, 'local-node');
    assert.equal(nodePrincipal?.subjectKind, 'node');
    node.close();
    await onceClose(node);
  } finally {
    await soloHarness.close();
  }

  const activated = isolatedRuntime();
  const operator = activated.writer.createPrincipal({ type: 'person', displayName: 'operator' }, [
    { role: 'operator', scope: { kind: 'global' } },
  ]);
  const operatorIssue = activated.writer.issueCredential(operator.id, 'operator');
  const activatedHarness = await startServer(activated);
  try {
    const ws = await connect(activatedHarness.url);
    const rejected = await request(ws, Methods.AUTH_CONNECT, {
      clientKind: 'node',
      token: await personAccess(activated, operatorIssue.secret),
    });
    assert.equal(rejected.ok, false);
    assert.equal(rejected.error?.code, 'AUTH_FORBIDDEN');
    assert.match(rejected.error?.userAction ?? '', /issue a node credential/u);
    ws.close();
    await onceClose(ws);
  } finally {
    await activatedHarness.close();
  }
});

test('all seven node frame paths accept node principals and refuse non-node principals', async () => {
  const runtime = isolatedRuntime();
  const admin = runtime.writer.createPrincipal({ type: 'person', displayName: 'frame-admin' }, [
    { role: 'admin', scope: { kind: 'global' } },
  ]);
  const adminIssue = runtime.writer.issueCredential(admin.id, 'frame-admin');
  const node = runtime.writer.createPrincipal(
    { type: 'node', displayName: 'frame-node', machine: 'frame-node' },
    [],
  );
  const nodeIssue = runtime.writer.issueCredential(node.id, 'frame-node');
  const frames: Array<{ name: string; data: string | Buffer }> = [
    {
      name: 'binary',
      data: Buffer.from([NODE_FRAME_MAGIC, 0, 0, 1, 0, 1, 1, 0x73, 0]),
    },
    {
      name: 'response',
      data: JSON.stringify({ type: 'res', id: 'unknown-node-request', ok: true, payload: {} }),
    },
    {
      name: 'fs.changed',
      data: JSON.stringify({
        type: 'event',
        event: 'node.fs.changed',
        payload: {
          requestId: 'unknown-watch',
          machine: 'frame-node',
          path: '/tmp/unknown',
          content: '',
        },
      }),
    },
    {
      name: 'exec.output',
      data: JSON.stringify({
        type: 'event',
        event: 'node.exec.output',
        payload: { requestId: 'unknown-node-request', stream: 'stdout', data: '' },
      }),
    },
    {
      name: 'resource.changed',
      data: JSON.stringify({
        type: 'event',
        event: 'node.resource.changed',
        payload: {
          machine: 'frame-node',
          slotId: 'frame-test-slot',
          resourceId: 'gateway',
          status: 'unknown',
        },
      }),
    },
    {
      name: 'tmux.workers.changed',
      data: JSON.stringify({
        type: 'event',
        event: 'node.tmux.workers.changed',
        payload: { machine: 'frame-node', panes: [] },
      }),
    },
    {
      name: 'metrics',
      data: JSON.stringify({
        type: 'event',
        event: 'node.metrics',
        payload: {
          machine: 'frame-node',
          metrics: {
            cpuPercent: 0,
            memoryPercent: 0,
            memoryUsedGb: 0,
            memoryTotalGb: 1,
            diskPercent: 0,
            loadAvg1: 0,
            loadAvg5: 0,
            collectedAt: new Date(0).toISOString(),
          },
        },
      }),
    },
  ];
  const harness = await startServer(runtime);
  try {
    for (const frame of frames) {
      const nodeWs = await connect(harness.url);
      const nodeAuth = await request(nodeWs, Methods.AUTH_CONNECT, {
        clientKind: 'node',
        token: nodeIssue.secret,
      });
      assert.equal(nodeAuth.ok, true, `${frame.name}: node authentication`);
      nodeWs.send(frame.data);
      await waitForFrameHandling();
      assert.equal(nodeWs.readyState, WebSocket.OPEN, `${frame.name}: node principal accepted`);
      nodeWs.close();
      await onceClose(nodeWs);

      const adminWs = await connect(harness.url);
      const adminAuth = await request(adminWs, Methods.AUTH_CONNECT, {
        clientKind: 'ui',
        token: await personAccess(runtime, adminIssue.secret),
      });
      assert.equal(adminAuth.ok, true, `${frame.name}: non-node authentication`);
      const closed = onceClose(adminWs);
      adminWs.send(frame.data);
      const denial = await closed;
      assert.equal(denial.code, 1008, `${frame.name}: non-node principal refused`);
      assert.match(denial.reason, /node authentication required/u, frame.name);
    }
  } finally {
    await harness.close();
  }
});

test(
  'unexpected resolver faults close structured node frames as internal failures',
  { timeout: 5_000 },
  async () => {
    const runtime = isolatedRuntime();
    const node = runtime.writer.createPrincipal(
      { type: 'node', displayName: 'fault-node', machine: 'fault-node' },
      [],
    );
    const nodeIssue = runtime.writer.issueCredential(node.id, 'fault-node');
    const harness = await startServer(runtime);
    try {
      const ws = await connect(harness.url);
      const auth = await request(ws, Methods.AUTH_CONNECT, {
        clientKind: 'node',
        token: nodeIssue.secret,
      });
      assert.equal(auth.ok, true);

      const resolveSessionPrincipal = runtime.resolver.resolveSessionPrincipal;
      runtime.resolver.resolveSessionPrincipal = () => {
        throw new Error('node resolver reload proof');
      };
      try {
        const close = onceClose(ws);
        ws.send(
          JSON.stringify({
            type: 'event',
            event: 'node.metrics',
            payload: {
              machine: 'fault-node',
              metrics: {
                cpuPercent: 0,
                memoryPercent: 0,
                memoryUsedGb: 0,
                memoryTotalGb: 1,
                diskPercent: 0,
                loadAvg1: 0,
                loadAvg5: 0,
                collectedAt: new Date(0).toISOString(),
              },
            },
          }),
        );
        const closed = await close;
        assert.equal(closed.code, 1011);
        assert.equal(closed.reason, 'internal gateway error');
        assert.doesNotMatch(closed.reason, /node resolver reload proof/u);
      } finally {
        runtime.resolver.resolveSessionPrincipal = resolveSessionPrincipal;
      }
    } finally {
      await harness.close();
    }
  },
);

test(
  'unexpected resolver faults close binary node frames as internal failures',
  { timeout: 5_000 },
  async () => {
    const runtime = isolatedRuntime();
    const node = runtime.writer.createPrincipal(
      { type: 'node', displayName: 'binary-fault-node', machine: 'binary-fault-node' },
      [],
    );
    const nodeIssue = runtime.writer.issueCredential(node.id, 'binary-fault-node');
    const harness = await startServer(runtime);
    try {
      const ws = await connect(harness.url);
      const auth = await request(ws, Methods.AUTH_CONNECT, {
        clientKind: 'node',
        token: nodeIssue.secret,
      });
      assert.equal(auth.ok, true);

      const resolveSessionPrincipal = runtime.resolver.resolveSessionPrincipal;
      runtime.resolver.resolveSessionPrincipal = () => {
        throw new Error('binary node resolver reload proof');
      };
      try {
        const close = onceClose(ws);
        ws.send(Buffer.from([NODE_FRAME_MAGIC, 0, 0, 1, 0, 1, 1, 0x73, 0]));
        const closed = await close;
        assert.equal(closed.code, 1011);
        assert.equal(closed.reason, 'internal gateway error');
        assert.doesNotMatch(closed.reason, /binary node resolver reload proof/u);
      } finally {
        runtime.resolver.resolveSessionPrincipal = resolveSessionPrincipal;
      }
    } finally {
      await harness.close();
    }
  },
);

test(
  'unexpected resolver faults return generic authenticated RPC errors without leakage',
  { timeout: 5_000 },
  async () => {
    const runtime = isolatedRuntime();
    const admin = runtime.writer.createPrincipal({ type: 'person', displayName: 'fault-admin' }, [
      { role: 'admin', scope: { kind: 'global' } },
    ]);
    const adminIssue = runtime.writer.issueCredential(admin.id, 'fault-admin');
    const harness = await startServer(runtime);
    try {
      const ws = await connect(harness.url);
      const auth = await request(ws, Methods.AUTH_CONNECT, {
        clientKind: 'ui',
        token: await personAccess(runtime, adminIssue.secret),
      });
      assert.equal(auth.ok, true);

      const resolveSessionPrincipal = runtime.resolver.resolveSessionPrincipal;
      runtime.resolver.resolveSessionPrincipal = () => {
        throw new Error('rpc resolver reload proof');
      };
      try {
        const response = await request(ws, Methods.GATEWAY_PING, {});
        assert.equal(response.ok, false);
        assert.equal(response.error?.code, 'INTERNAL_ERROR');
        assert.equal(response.error?.message, 'Internal gateway error');
        assert.doesNotMatch(JSON.stringify(response), /rpc resolver reload proof/u);
      } finally {
        runtime.resolver.resolveSessionPrincipal = resolveSessionPrincipal;
      }
      ws.close();
      await onceClose(ws);
    } finally {
      await harness.close();
    }
  },
);

test(
  'auth.connect store faults return generic errors without unhandled rejection leakage',
  { timeout: 5_000 },
  async () => {
    const runtime = isolatedRuntime();
    const harness = await startServer(runtime);
    try {
      const resolveSecret = runtime.resolver.resolveSecret;
      runtime.resolver.resolveSecret = () => {
        throw new Error('credential store /private/review-auth-connect.json truncated');
      };
      try {
        const ws = await connect(harness.url);
        const response = await request(ws, Methods.AUTH_CONNECT, {
          clientKind: 'ui',
          token: 'fs_fault_injection',
        });
        assert.equal(response.ok, false);
        assert.equal(response.error?.code, 'INTERNAL_ERROR');
        assert.equal(response.error?.message, 'Internal gateway error');
        assert.doesNotMatch(JSON.stringify(response), /review-auth-connect|credentials?/u);
        ws.close();
        await onceClose(ws);
      } finally {
        runtime.resolver.resolveSecret = resolveSecret;
      }
    } finally {
      await harness.close();
    }
  },
);

test(
  'route authorization faults return generic errors without internal message leakage',
  { timeout: 5_000 },
  async () => {
    const runtime = isolatedRuntime();
    const admin = runtime.writer.createPrincipal(
      { type: 'person', displayName: 'route-fault-admin' },
      [{ role: 'admin', scope: { kind: 'global' } }],
    );
    const adminIssue = runtime.writer.issueCredential(admin.id, 'route-fault-admin');
    const harness = await startServer(runtime);
    try {
      const ws = await connect(harness.url);
      const auth = await request(ws, Methods.AUTH_CONNECT, {
        clientKind: 'ui',
        token: await personAccess(runtime, adminIssue.secret),
      });
      assert.equal(auth.ok, true);

      const resolveSessionPrincipal = runtime.resolver.resolveSessionPrincipal;
      let resolutionCount = 0;
      runtime.resolver.resolveSessionPrincipal = (session) => {
        resolutionCount += 1;
        if (resolutionCount === 2) {
          throw new Error('credential store /private/review-route-fault.json truncated');
        }
        return resolveSessionPrincipal.call(runtime.resolver, session);
      };
      try {
        const response = await request(ws, Methods.GATEWAY_PING, {});
        assert.equal(resolutionCount, 2);
        assert.equal(response.ok, false);
        assert.equal(response.error?.code, 'INTERNAL_ERROR');
        assert.equal(response.error?.message, 'Internal gateway error');
        assert.doesNotMatch(JSON.stringify(response), /review-route-fault|credentials?/u);
      } finally {
        runtime.resolver.resolveSessionPrincipal = resolveSessionPrincipal;
      }
      ws.close();
      await onceClose(ws);
    } finally {
      await harness.close();
    }
  },
);

test(
  'authenticated handler validation remains descriptive after resolver fault containment',
  { timeout: 5_000 },
  async () => {
    const runtime = isolatedRuntime();
    const admin = runtime.writer.createPrincipal(
      { type: 'person', displayName: 'handler-validation-admin' },
      [{ role: 'admin', scope: { kind: 'global' } }],
    );
    const adminIssue = runtime.writer.issueCredential(admin.id, 'handler-validation-admin');
    const harness = await startServer(runtime);
    try {
      const ws = await connect(harness.url);
      const auth = await request(ws, Methods.AUTH_CONNECT, {
        clientKind: 'ui',
        token: await personAccess(runtime, adminIssue.secret),
      });
      assert.equal(auth.ok, true);

      const response = await request(ws, Methods.PAIRING_CREATE, {
        gatewayUrl: 'ws://127.0.0.1:7777/ws',
      });
      assert.equal(response.ok, false);
      assert.equal(response.error?.code, 'METHOD_ERROR');
      assert.equal(response.error?.message, 'pairing.create requires authority');
      ws.close();
      await onceClose(ws);
    } finally {
      await harness.close();
    }
  },
);

test(
  'credential RPC distinguishes deliberate writer refusals from unexpected store faults',
  { timeout: 5_000 },
  async () => {
    const runtime = isolatedRuntime();
    const admin = runtime.writer.createPrincipal(
      { type: 'person', displayName: 'credential-writer-admin' },
      [{ role: 'admin', scope: { kind: 'global' } }],
    );
    const adminIssue = runtime.writer.issueCredential(admin.id, 'credential-writer-admin');
    const harness = await startServer(runtime);
    try {
      const ws = await connect(harness.url);
      const auth = await request(ws, Methods.AUTH_CONNECT, {
        clientKind: 'ui',
        token: await personAccess(runtime, adminIssue.secret),
      });
      assert.equal(auth.ok, true);

      const refusal = await request(ws, Methods.CREDENTIAL_REVOKE, {
        credentialId: adminIssue.record.id,
      });
      assert.equal(refusal.ok, false);
      assert.equal(refusal.error?.code, 'CREDENTIAL_STORE_REFUSED');
      assert.match(refusal.error?.message ?? '', /last active admin credential/u);
      assert.match(refusal.error?.userAction ?? '', /issue a replacement admin credential first/u);

      const lockPath = join(runtime.store.env.FARMSLOT_HOME!, 'credentials.lock');
      writeFileSync(lockPath, `${process.pid}\n`, { mode: 0o600 });
      const consoleError = console.error;
      let lockDiagnostic = '';
      console.error = (...args: unknown[]) => {
        lockDiagnostic += `${args.map(String).join(' ')}\n`;
      };
      try {
        const lockRefusal = await request(ws, Methods.PRINCIPAL_CREATE, {
          subject: { type: 'service', displayName: 'lock-refusal-probe' },
          roles: [],
        });
        assert.equal(lockRefusal.ok, false);
        assert.equal(lockRefusal.error?.code, 'CREDENTIAL_STORE_REFUSED');
        assert.match(lockRefusal.error?.message ?? '', /Another Farmslot process is writing/u);
        assert.match(lockRefusal.error?.userAction ?? '', /wait for it to finish/u);
        assert.doesNotMatch(JSON.stringify(lockRefusal), /\bpid\s+\d+\b/iu);
      } finally {
        console.error = consoleError;
        unlinkSync(lockPath);
      }
      assert.match(lockDiagnostic, new RegExp(`holder pid ${process.pid}\\b`, 'u'));

      const issueCredential = runtime.writer.issueCredential;
      runtime.writer.issueCredential = () => {
        throw new Error(
          'Unable to load credential store /private/review-principal-store.json: truncated JSON',
        );
      };
      try {
        const fault = await request(ws, Methods.CREDENTIAL_ISSUE, {
          principalId: admin.id,
          displayName: 'fault-probe',
        });
        assert.equal(fault.ok, false);
        assert.equal(fault.error?.code, 'INTERNAL_ERROR');
        assert.equal(fault.error?.message, 'Internal gateway error');
        assert.doesNotMatch(
          JSON.stringify(fault),
          /review-principal-store|credentials?|truncated/u,
        );
      } finally {
        runtime.writer.issueCredential = issueCredential;
      }
      ws.close();
      await onceClose(ws);
    } finally {
      await harness.close();
    }
  },
);

test(
  'unexpected pairing store faults return generic unauthenticated errors without leakage',
  { timeout: 5_000 },
  async () => {
    const runtime = isolatedRuntime();
    const admin = runtime.writer.createPrincipal({ type: 'person', displayName: 'pair-admin' }, [
      { role: 'admin', scope: { kind: 'global' } },
    ]);
    runtime.writer.issueCredential(admin.id, 'pair-admin');
    const pairing = pairingCreate(
      {
        gatewayUrl: 'ws://127.0.0.1:7777/ws',
        authority: {
          kind: 'new-service-principal',
          displayName: 'paired-operator',
          roles: [{ role: 'operator', scope: { kind: 'global' } }],
        },
      },
      runtime,
    );
    const harness = await startServer(runtime);
    try {
      const ws = await connect(harness.url);
      const expectedDenial = await request(ws, Methods.PAIRING_EXCHANGE, {
        code: 'invalid-pairing-code',
      });
      assert.equal(expectedDenial.ok, false);
      assert.equal(expectedDenial.error?.code, 'PAIRING_FAILED');
      assert.equal(expectedDenial.error?.message, 'Pairing code is invalid or expired');

      const provisionPairedServicePrincipal = runtime.writer.provisionPairedServicePrincipal;
      runtime.writer.provisionPairedServicePrincipal = () => {
        throw new Error('credential store /private/farmslot/credentials.json locked by pid 4242');
      };
      try {
        const response = await request(ws, Methods.PAIRING_EXCHANGE, { code: pairing.code });
        assert.equal(response.ok, false);
        assert.equal(response.error?.code, 'PAIRING_FAILED');
        assert.equal(response.error?.message, 'Pairing exchange failed');
        assert.doesNotMatch(JSON.stringify(response), /credentials\.json|pid 4242/u);
      } finally {
        runtime.writer.provisionPairedServicePrincipal = provisionPairedServicePrincipal;
      }
      ws.close();
      await onceClose(ws);
    } finally {
      await harness.close();
    }
  },
);

test(
  'broadcast authorization filters operators and contains receiver resolution faults',
  { timeout: 5_000 },
  async () => {
    const runtime = isolatedRuntime();
    const admin = runtime.writer.createPrincipal(
      { type: 'person', displayName: 'broadcast-admin' },
      [{ role: 'admin', scope: { kind: 'global' } }],
    );
    const adminIssue = runtime.writer.issueCredential(admin.id, 'broadcast-admin');
    const operator = runtime.writer.createPrincipal(
      { type: 'person', displayName: 'broadcast-operator' },
      [{ role: 'operator', scope: { kind: 'global' } }],
    );
    const operatorIssue = runtime.writer.issueCredential(operator.id, 'broadcast-operator');
    const harness = await startServer(runtime);
    try {
      const adminWs = await connect(harness.url);
      const adminAuth = await request(adminWs, Methods.AUTH_CONNECT, {
        clientKind: 'ui',
        token: await personAccess(runtime, adminIssue.secret),
      });
      assert.equal(adminAuth.ok, true);
      const operatorWs = await connect(harness.url);
      const operatorAuth = await request(operatorWs, Methods.AUTH_CONNECT, {
        clientKind: 'ui',
        token: await personAccess(runtime, operatorIssue.secret),
      });
      assert.equal(operatorAuth.ok, true);

      const allowedRun = waitForEvent(operatorWs, Events.RUN_UPDATED, 'operator-allowed');
      broadcastEvent(Events.RUN_UPDATED, { proof: 'operator-allowed' });
      await allowedRun;

      const adminDecision = waitForEvent(adminWs, Events.DECISION_NEW, 'operator-denied');
      const operatorDecision = expectNoEvent(operatorWs, Events.DECISION_NEW, 'operator-denied');
      broadcastEvent(Events.DECISION_NEW, { proof: 'operator-denied' });
      await adminDecision;
      await operatorDecision;

      const resolveSessionPrincipal = runtime.resolver.resolveSessionPrincipal;
      runtime.resolver.resolveSessionPrincipal = (session) => {
        if (
          session.authentication?.kind === 'credential' &&
          session.authentication.credentialId === adminIssue.record.id
        ) {
          throw new Error('broadcast credential store /private/credentials.json truncated');
        }
        return resolveSessionPrincipal.call(runtime.resolver, session);
      };
      try {
        const continuedRun = waitForEvent(operatorWs, Events.RUN_UPDATED, 'fault-contained');
        assert.doesNotThrow(() => broadcastEvent(Events.RUN_UPDATED, { proof: 'fault-contained' }));
        await continuedRun;
      } finally {
        runtime.resolver.resolveSessionPrincipal = resolveSessionPrincipal;
      }

      adminWs.close();
      operatorWs.close();
      await Promise.all([onceClose(adminWs), onceClose(operatorWs)]);
    } finally {
      await harness.close();
    }
  },
);

test('latching activation closes every open solo session immediately', async () => {
  const runtime = isolatedRuntime();
  const harness = await startServer(runtime);
  try {
    const ws = await connect(harness.url);
    const close = onceClose(ws);
    const principal = runtime.writer.createPrincipal(
      { type: 'person', displayName: 'first-operator' },
      [{ role: 'operator', scope: { kind: 'global' } }],
    );
    runtime.writer.issueCredential(principal.id, 'first-operator');
    const closed = await close;
    assert.equal(closed.code, 1008);
    assert.match(closed.reason, /authorization changed/u);
  } finally {
    await harness.close();
  }
});

test('activation-latching issuance returns both one-time secrets before closing the session', async () => {
  const runtime = isolatedRuntime();
  const harness = await startServer(runtime);
  try {
    const ws = await connect(harness.url);
    const auth = await request(ws, Methods.AUTH_CONNECT, { clientKind: 'ui' });
    assert.equal(auth.ok, true);
    const created = await request(ws, Methods.PRINCIPAL_CREATE, {
      subject: { type: 'person', displayName: 'first-operator' },
      roles: [{ role: 'operator', scope: { kind: 'global' } }],
    });
    assert.equal(created.ok, true);
    const close = onceClose(ws);
    const issued = await request(ws, Methods.CREDENTIAL_ISSUE, {
      principalId: (created.payload as PrincipalCreateResult).principal.id,
      displayName: 'first-operator',
    });
    assert.equal(issued.ok, true);
    const issue = issued.payload as CredentialIssueResult;
    assert.match(issue.secret, /^fs_/u);
    assert.match(issue.adminGrant?.secret ?? '', /^fs_/u);
    assert.equal(issue.activationLatched, true);
    assert.equal((await close).code, 1008);
  } finally {
    await harness.close();
  }
});

test('webhook ingress requires a configured stored admin service principal', () => {
  const runtime = isolatedRuntime();
  const project = { webhooks: { auto_dispatch: true } } as ProjectConfig;
  const resolvePrincipal = (principalId: string) =>
    runtime.resolver.resolvePrincipalId(principalId);

  const missingConfiguration = resolveWebhookWorkOriginator(project, 'github', resolvePrincipal);
  assert.equal(missingConfiguration.ok, false);
  if (!missingConfiguration.ok) assert.match(missingConfiguration.message, /github_principal_id/u);

  const authority = runtime.writer.createPrincipal(
    { type: 'service', displayName: 'github-ingress' },
    [{ role: 'admin', scope: { kind: 'global' } }],
  );
  const configured = resolveWebhookWorkOriginator(
    {
      ...project,
      webhooks: { ...project.webhooks, github_principal_id: authority.id },
    },
    'github',
    resolvePrincipal,
  );
  assert.deepEqual(configured, {
    ok: true,
    originator: { kind: 'principal', principalId: authority.id },
  });
  // Config binds generation zero: a reused id is named as replaced, not missing.
  const replaced = resolveWebhookWorkOriginator(
    { ...project, webhooks: { ...project.webhooks, github_principal_id: authority.id } },
    'github',
    () => ({ ok: false, reason: 'generation_mismatch' }),
  );
  assert.equal(replaced.ok, false);
  if (!replaced.ok) assert.match(replaced.message, /has been replaced by a newer identity/u);
});

test('scoped source mutations require admin credentials and never trust wire actor fields', async () => {
  const runtime = isolatedRuntime();
  const operator = runtime.writer.createPrincipal(
    { type: 'person', displayName: 'source-operator' },
    [{ role: 'operator', scope: { kind: 'global' } }],
  );
  const credential = runtime.writer.issueCredential(operator.id, 'source-operator-device');
  const harness = await startServer(runtime);
  try {
    const ws = await connect(harness.url);
    await request(ws, Methods.AUTH_CONNECT, {
      clientKind: 'ui',
      token: await personAccess(runtime, credential.secret),
    });
    for (const method of [
      Methods.SOURCES_STATUS,
      Methods.SOURCES_SYNC,
      Methods.SOURCES_PIN,
      Methods.SOURCES_UNPIN,
    ]) {
      const response = await request(ws, method, {
        sourceId: 'pack',
        scope: 'farm',
        targetId: 'farm',
        ref: 'experiment',
        actor: 'forged-admin',
      });
      assert.equal(response.ok, false);
      assert.equal(response.error?.code, 'AUTH_FORBIDDEN');
    }
    ws.close();
    await onceClose(ws);
  } finally {
    await harness.close();
  }
});

async function personAccess(
  runtime: ReturnType<typeof isolatedRuntime>,
  credential: string,
): Promise<string> {
  return (
    await runtime.writer.exchangePersonCredential(credential, {
      deviceName: 'Authorization fixture',
      deviceKind: 'cli',
    })
  ).accessToken;
}

test('resource capabilities and principal generations reach farm, node and native-only connections', async () => {
  const runtime = isolatedRuntime();
  const admin = runtime.writer.createPrincipal(
    { type: 'service', displayName: 'capability-admin' },
    [{ role: 'admin', scope: { kind: 'global' } }],
  );
  const owner = runtime.writer.createPrincipal(
    { type: 'service', displayName: 'capability-owner' },
    [],
  );
  const node = runtime.writer.createPrincipal(
    {
      type: 'node',
      displayName: 'capability-node',
      machine: 'capability-node',
      nativeOwnerPrincipalId: owner.id,
    },
    [],
  );
  const subjects = [
    { principal: admin, clientKind: 'ui', access: 'farm' },
    { principal: owner, clientKind: 'companion', access: 'native' },
    { principal: node, clientKind: 'node', access: 'none' },
  ];
  const issued = subjects.map((subject) => ({
    ...subject,
    credential: runtime.writer.issueCredential(subject.principal.id, 'capability-proof'),
  }));
  const harness = await startServer(runtime);
  try {
    for (const subject of issued) {
      const ws = await connect(harness.url);
      const events: EventFrame[] = [];
      ws.on('message', (raw) => {
        const frame = JSON.parse(raw.toString()) as EventFrame;
        if (frame.type === 'event') events.push(frame);
      });
      const response = await request(ws, Methods.AUTH_CONNECT, {
        clientKind: subject.clientKind,
        token: subject.credential.secret,
      });
      assert.equal(response.ok, true);
      const auth = response.payload as GatewayAuthConnectResult;
      assert.equal(auth.principal?.generation, 0);
      assert.equal(auth.capabilities.workspaceAccess, subject.access);
      assert.deepEqual(auth.capabilities.resourceChanges, {
        version: 1,
        epoch: resourceRevisions.epoch,
        versionLists: true,
        summaryRows: RUN_LIST_SUMMARY_REVISION,
        entitySync: true,
        observedReads: 1,
        workspaceReads: 1,
        upstreamObservers: {
          version: 1,
          methods: [
            'gateway.status',
            'config.githubAccounts',
            'pr.list',
            'pr.status',
            'pr.forSlot',
            'pr.reviewComments',
            'runner.modelCatalog',
            'providerAccounts.snapshot',
            'fs.index',
            'native.session.workspace.index',
          ],
        },
      });
      assert.equal(auth.capabilities.batchedContent, true);
      if (subject.access === 'native') {
        await request(ws, Methods.SOURCES_STATUS, {});
        assert(!events.some((event) => event.event === Events.HELLO));
      }
      ws.close();
      await onceClose(ws);
    }
  } finally {
    await harness.close();
  }
});

test('resource.changed uses the key read authorization and read replies carry revision metadata', async () => {
  const runtime = isolatedRuntime();
  const admin = runtime.writer.createPrincipal({ type: 'service', displayName: 'resource-admin' }, [
    { role: 'admin', scope: { kind: 'global' } },
  ]);
  const operator = runtime.writer.createPrincipal(
    { type: 'service', displayName: 'resource-operator' },
    [{ role: 'operator', scope: { kind: 'global' } }],
  );
  const adminCredential = runtime.writer.issueCredential(admin.id, 'admin-resource-proof');
  const operatorCredential = runtime.writer.issueCredential(operator.id, 'operator-resource-proof');
  const nativeOwner = runtime.writer.createPrincipal(
    { type: 'service', displayName: 'resource-native-owner' },
    [],
  );
  runtime.writer.createPrincipal(
    {
      type: 'node',
      displayName: 'resource-node',
      machine: 'resource-node',
      nativeOwnerPrincipalId: nativeOwner.id,
    },
    [],
  );
  const nativeCredential = runtime.writer.issueCredential(nativeOwner.id, 'native-resource-proof');
  const harness = await startServer(runtime);
  try {
    const allowed = await connect(harness.url);
    const denied = await connect(harness.url);
    const native = await connect(harness.url);
    await request(allowed, Methods.AUTH_CONNECT, {
      clientKind: 'ui',
      token: adminCredential.secret,
    });
    await request(denied, Methods.AUTH_CONNECT, {
      clientKind: 'ui',
      token: operatorCredential.secret,
    });
    const nativeAuth = await request(native, Methods.AUTH_CONNECT, {
      clientKind: 'companion',
      token: nativeCredential.secret,
    });
    assert.equal(
      (nativeAuth.payload as GatewayAuthConnectResult).capabilities.workspaceAccess,
      'native',
    );
    const snapshot = await request(allowed, Methods.SOURCES_STATUS, {});
    assert.equal(snapshot.ok, true);
    assert.equal(snapshot.resourceState?.epoch, resourceRevisions.epoch);
    assert.deepEqual(snapshot.resourceState?.dependencies, [
      {
        key: { family: 'sources', scope: 'farm' },
        revision: resourceRevisions.revision({ family: 'sources', scope: 'farm' }),
      },
    ]);
    const runList = await request(denied, Methods.RUN_LIST, { limit: 0 });
    assert.equal(runList.ok, true);
    assert.deepEqual(runList.resourceState?.dependencies, [
      {
        key: { family: 'runs', scope: 'farm' },
        revision: resourceRevisions.revision({ family: 'runs', scope: 'farm' }),
      },
    ]);
    const nodeList = await request(denied, Methods.NODES_LIST, {});
    assert.equal(nodeList.ok, true);
    assert.deepEqual(nodeList.resourceState?.dependencies, [
      {
        key: { family: 'node', scope: 'farm' },
        revision: resourceRevisions.revision({ family: 'node', scope: 'farm' }),
      },
    ]);
    assert.equal((await request(native, Methods.NODES_LIST, {})).error?.code, 'AUTH_FORBIDDEN');
    const deniedNotices: EventFrame[] = [];
    const nativeNotices: EventFrame[] = [];
    native.on('message', (raw) => {
      const frame = JSON.parse(raw.toString()) as EventFrame;
      if (frame.event === Events.RESOURCE_CHANGED) nativeNotices.push(frame);
    });
    denied.on('message', (raw) => {
      const frame = JSON.parse(raw.toString()) as EventFrame;
      if (frame.event === Events.RESOURCE_CHANGED) deniedNotices.push(frame);
    });
    const received = new Promise<EventFrame>((resolve) =>
      allowed.on('message', (raw) => {
        const frame = JSON.parse(raw.toString()) as EventFrame;
        if (frame.event === Events.RESOURCE_CHANGED) resolve(frame);
      }),
    );
    broadcastEvent(Events.RESOURCE_CHANGED, {
      version: 1,
      epoch: resourceRevisions.epoch,
      changes: [
        { key: { family: 'sources', scope: 'farm' }, revision: 999, kind: 'updated' },
        { key: { family: 'runs', scope: 'farm' }, revision: 1, kind: 'updated' },
        { key: { family: 'run', runId: 'changed-run' }, revision: 1, kind: 'updated' },
        { key: { family: 'family', familyId: 'changed-family' }, revision: 1, kind: 'updated' },
        { key: { family: 'decisions', scope: 'farm' }, revision: 1, kind: 'updated' },
        {
          key: { family: 'decision', decisionId: 'changed-decision' },
          revision: 1,
          kind: 'updated',
        },
        { key: { family: 'gate', runId: 'changed-run' }, revision: 1, kind: 'updated' },
        { key: { family: 'package', runId: 'changed-run' }, revision: 1, kind: 'updated' },
        { key: { family: 'review', runId: 'changed-run' }, revision: 1, kind: 'updated' },
        { key: { family: 'artifacts', runId: 'changed-run' }, revision: 1, kind: 'updated' },
        { key: { family: 'slots', scope: 'farm' }, revision: 1, kind: 'updated' },
        { key: { family: 'slot', slotId: 'changed-slot' }, revision: 1, kind: 'updated' },
        { key: { family: 'node', nodeId: 'changed-node' }, revision: 1, kind: 'updated' },
        { key: { family: 'node', scope: 'farm' }, revision: 1, kind: 'updated' },
        { key: { family: 'pressure', nodeId: 'changed-node' }, revision: 1, kind: 'updated' },
        { key: { family: 'capabilities' }, revision: 1, kind: 'updated' },
        {
          key: { family: 'progress', runId: 'changed-run', contextId: 'review' },
          revision: 1,
          kind: 'updated',
        },
        {
          key: { family: 'capability', capabilityId: 'changed-capability' },
          revision: 1,
          kind: 'updated',
        },
      ],
    });
    const frame = await received;
    assert.deepEqual((frame.payload as { changes: unknown[] }).changes, [
      { key: { family: 'sources', scope: 'farm' }, revision: 999, kind: 'updated' },
      { key: { family: 'runs', scope: 'farm' }, revision: 1, kind: 'updated' },
      { key: { family: 'run', runId: 'changed-run' }, revision: 1, kind: 'updated' },
      { key: { family: 'family', familyId: 'changed-family' }, revision: 1, kind: 'updated' },
      { key: { family: 'decisions', scope: 'farm' }, revision: 1, kind: 'updated' },
      { key: { family: 'decision', decisionId: 'changed-decision' }, revision: 1, kind: 'updated' },
      { key: { family: 'gate', runId: 'changed-run' }, revision: 1, kind: 'updated' },
      { key: { family: 'package', runId: 'changed-run' }, revision: 1, kind: 'updated' },
      { key: { family: 'review', runId: 'changed-run' }, revision: 1, kind: 'updated' },
      { key: { family: 'artifacts', runId: 'changed-run' }, revision: 1, kind: 'updated' },
      { key: { family: 'slots', scope: 'farm' }, revision: 1, kind: 'updated' },
      { key: { family: 'slot', slotId: 'changed-slot' }, revision: 1, kind: 'updated' },
      { key: { family: 'node', nodeId: 'changed-node' }, revision: 1, kind: 'updated' },
      { key: { family: 'node', scope: 'farm' }, revision: 1, kind: 'updated' },
      { key: { family: 'pressure', nodeId: 'changed-node' }, revision: 1, kind: 'updated' },
      { key: { family: 'capabilities' }, revision: 1, kind: 'updated' },
      {
        key: { family: 'progress', runId: 'changed-run', contextId: 'review' },
        revision: 1,
        kind: 'updated',
      },
      {
        key: { family: 'capability', capabilityId: 'changed-capability' },
        revision: 1,
        kind: 'updated',
      },
    ]);
    // This response is a websocket ordering barrier, rather than a fixed absence wait.
    const refusal = await request(denied, Methods.SOURCES_STATUS, {});
    assert.equal(refusal.error?.code, 'AUTH_FORBIDDEN');
    assert.equal((await request(denied, Methods.FLEET_STATUS, {})).error?.code, 'AUTH_FORBIDDEN');
    assert.equal((await request(native, Methods.FLEET_STATUS, {})).error?.code, 'AUTH_FORBIDDEN');
    assert.deepEqual(nativeNotices, [], 'Native ownership does not grant farm slot or run keys');
    assert.deepEqual(
      deniedNotices.map((notice) => notice.payload),
      [
        {
          version: 1,
          epoch: resourceRevisions.epoch,
          changes: [
            { key: { family: 'runs', scope: 'farm' }, revision: 1, kind: 'updated' },
            { key: { family: 'node', nodeId: 'changed-node' }, revision: 1, kind: 'updated' },
            { key: { family: 'node', scope: 'farm' }, revision: 1, kind: 'updated' },
          ],
        },
      ],
    );
    allowed.close();
    denied.close();
    native.close();
    await Promise.all([onceClose(allowed), onceClose(denied), onceClose(native)]);
  } finally {
    await harness.close();
  }
});

test('a resource authorization fault forces receiver resynchronization', async () => {
  const runtime = isolatedRuntime();
  const harness = await startServer(runtime);
  const original = runtime.resolver.resolveSessionPrincipal;
  try {
    const ws = await connect(harness.url);
    await request(ws, Methods.AUTH_CONNECT, { clientKind: 'ui' });
    runtime.resolver.resolveSessionPrincipal = () => {
      throw new Error('resource authorization fault proof');
    };
    const closed = onceClose(ws);
    broadcastEvent(Events.RESOURCE_CHANGED, {
      version: 1,
      epoch: resourceRevisions.epoch,
      changes: [{ key: { family: 'sources', scope: 'farm' }, revision: 1, kind: 'updated' }],
    });
    const outcome = await closed;
    assert.equal(outcome.code, 1011);
    assert.equal(outcome.reason, 'Resource synchronization requires reconnect');
  } finally {
    runtime.resolver.resolveSessionPrincipal = original;
    await harness.close();
  }
});

function isolatedRuntime() {
  const runtime = createGatewayAuthRuntime({
    FARMSLOT_HOME: mkdtempSync(join(tmpdir(), 'farmslot-server-auth-')),
    GATEWAY_HOST: '127.0.0.1',
  });
  initializeGatewayIdentity(runtime, { host: '127.0.0.1' });
  return runtime;
}

async function startServer(runtime: ReturnType<typeof isolatedRuntime>) {
  const server = createServer();
  const wss = createWebSocketServer(server, runtime);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('missing test server address');
  return {
    url: `ws://127.0.0.1:${address.port}`,
    close: async () => {
      for (const client of wss.clients) client.terminate();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    },
  };
}

async function connect(url: string): Promise<WebSocket> {
  const ws = new WebSocket(url);
  await new Promise<void>((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('error', reject);
  });
  return ws;
}

let requestId = 0;
async function request(ws: WebSocket, method: string, params: unknown): Promise<ResponseFrame> {
  const id = `auth-test-${++requestId}`;
  const response = new Promise<ResponseFrame>((resolve, reject) => {
    const onMessage = (data: WebSocket.RawData) => {
      const frame = JSON.parse(data.toString()) as ResponseFrame;
      if (frame.type !== 'res' || frame.id !== id) return;
      ws.off('message', onMessage);
      resolve(frame);
    };
    ws.on('message', onMessage);
    ws.once('error', reject);
  });
  const frame: RequestFrame = { type: 'req', id, method, params };
  ws.send(JSON.stringify(frame));
  return response;
}

function onceClose(ws: WebSocket): Promise<{ code: number; reason: string }> {
  return new Promise((resolve) => {
    ws.once('close', (code, reason) => resolve({ code, reason: reason.toString() }));
  });
}

function waitForEvent(ws: WebSocket, event: string, proof: string): Promise<EventFrame> {
  return new Promise((resolve, reject) => {
    const onMessage = (data: WebSocket.RawData) => {
      const frame = JSON.parse(data.toString()) as EventFrame;
      if (
        frame.type !== 'event' ||
        frame.event !== event ||
        (frame.payload as { proof?: unknown } | undefined)?.proof !== proof
      ) {
        return;
      }
      ws.off('message', onMessage);
      resolve(frame);
    };
    ws.on('message', onMessage);
    ws.once('error', reject);
  });
}

function expectNoEvent(ws: WebSocket, event: string, proof: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const onMessage = (data: WebSocket.RawData) => {
      const frame = JSON.parse(data.toString()) as EventFrame;
      if (
        frame.type !== 'event' ||
        frame.event !== event ||
        (frame.payload as { proof?: unknown } | undefined)?.proof !== proof
      ) {
        return;
      }
      clearTimeout(timer);
      ws.off('message', onMessage);
      reject(new Error(`operator received forbidden ${event} event`));
    };
    const timer = setTimeout(() => {
      ws.off('message', onMessage);
      resolve();
    }, 25);
    ws.on('message', onMessage);
  });
}

async function waitForFrameHandling(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 25));
}
