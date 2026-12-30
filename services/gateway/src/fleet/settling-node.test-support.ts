import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { WebSocket } from 'ws';

import {
  type NodeLinkCapabilities,
  nodeLinkCapabilities,
  type NodeLinkSettleParams,
  type NodeLinkUnsettledCommand,
  PROTOCOL_VERSION,
} from '@farmslot/protocol';

import { NodeLinkAgent } from '../../../node/src/link/agent.js';

import { registerNode, unregisterByWs } from './machine-registry.js';
import { acceptNodeLinkStream } from './node-link.js';
import { handleNodeResponse } from './node-rpc.js';

/** `ws` builds its server-side sockets this way: never connected, so no network. */
function openSocket(): WebSocket {
  const socket: WebSocket = Reflect.construct(WebSocket, [null, undefined, { autoPong: true }]);
  Object.defineProperty(socket, 'readyState', { value: WebSocket.OPEN });
  return socket;
}

type Declared = Pick<
  NonNullable<Parameters<typeof registerNode>[13]>,
  'nodeLink' | 'nodePrincipal'
>;

function register(machine: string, socket: WebSocket, declared: Declared): void {
  registerNode(
    machine,
    process.pid,
    socket,
    PROTOCOL_VERSION,
    PROTOCOL_VERSION,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    () => true,
    undefined,
    undefined,
    { node: { protocolVersion: PROTOCOL_VERSION }, ...declared },
  );
}

export interface SettlingNode {
  /** Every settle request the gateway sent. */
  readonly asked: NodeLinkSettleParams[];
  disconnect(): void;
}

/**
 * Connects a node through the real registry whose socket answers `node.link.resource.settle` with
 * what `answer` says is still open, and refuses anything else.
 */
export function connectSettlingNode(
  machine: string,
  answer: (
    params: NodeLinkSettleParams,
  ) => NodeLinkUnsettledCommand[] | Promise<NodeLinkUnsettledCommand[]>,
): SettlingNode {
  const asked: NodeLinkSettleParams[] = [];
  const socket = openSocket();
  socket.send = (raw: unknown) => {
    const frame = JSON.parse(String(raw)) as {
      id: string;
      method: string;
      params: NodeLinkSettleParams;
    };
    if (frame.method !== 'node.link.resource.settle') {
      const refusal = `fixture node does not serve ${frame.method}`;
      queueMicrotask(() =>
        handleNodeResponse(frame.id, false, undefined, refusal, undefined, socket),
      );
      return;
    }
    asked.push(frame.params);
    void Promise.resolve(answer(frame.params)).then((unsettled) =>
      handleNodeResponse(frame.id, true, { unsettled }, undefined, undefined, socket),
    );
  };
  register(machine, socket, { nodeLink: { commands: 1, resourceSettle: 1 } });
  return { asked, disconnect: () => void unregisterByWs(socket) };
}

export interface LinkedNode {
  /** Starts a process that runs until it is cancelled, as `runId`'s or as the gateway's own. */
  hang(resourceId: string, runId?: string): Promise<{ pid: number; ended: Promise<unknown> }>;
  /** Every method the gateway called. */
  readonly methods: string[];
  /** Every frame the gateway sent, in the same order. */
  readonly frames: { method: string; params: unknown }[];
  readonly agent: NodeLinkAgent;
  readonly principal: { principalId: string; generation: number };
  disconnect(): Promise<void>;
}

/** Connects a node through the real registry whose commands the real node agent runs. */
export async function connectNodeAgent(
  machine: string,
  root: string,
  withhold: readonly (keyof NodeLinkCapabilities)[] = [],
): Promise<LinkedNode> {
  const principal = { principalId: `${machine}-fixture`, generation: 0 };
  const socket = openSocket();
  const agent = new NodeLinkAgent(
    path.join(root, 'receipts'),
    machine,
    principal,
    () => true,
    (frame) => {
      void acceptNodeLinkStream(socket, frame.payload);
      return true;
    },
  );
  const methods: string[] = [];
  const frames: LinkedNode['frames'] = [];
  socket.send = (raw: unknown) => {
    const frame = JSON.parse(String(raw)) as { id: string; method: string; params: unknown };
    methods.push(frame.method);
    frames.push({ method: frame.method, params: frame.params });
    void agent.handle(frame.method, frame.params).then(
      (payload) => handleNodeResponse(frame.id, true, payload, undefined, undefined, socket),
      (error: Error & { code?: string; details?: unknown }) =>
        handleNodeResponse(
          frame.id,
          false,
          undefined,
          error.message,
          error.code,
          socket,
          error.details,
        ),
    );
  };
  const nodeLink = nodeLinkCapabilities(agent.capabilities);
  for (const capability of withhold) delete nodeLink?.[capability];
  register(machine, socket, { nodeLink, nodePrincipal: principal });
  let sequence = 0;
  return {
    ...{ methods, frames, agent, principal },
    async hang(resourceId, runId) {
      const id = `hang-${++sequence}`;
      const started = path.join(root, id);
      const script = `require('node:fs').writeFileSync(process.argv[1], String(process.pid)); setInterval(() => {}, 1000)`;
      const input = {
        argv: [process.execPath, '-e', script, started],
        cwd: root,
        timeoutMs: 600_000,
        maxOutputBytes: 1024,
      };
      const lease = { contextId: 'workspace', leaseId: `workspace:${resourceId}`, generation: '1' };
      const shared = {
        target: { nodeId: machine, resourceId },
        authority: {
          requester: { kind: 'system' as const },
          executor: principal,
          grantId: id,
          approvalId: id,
          approval: 'framework' as const,
          ...(runId ? { lease: { runId, ...lease } } : {}),
        },
        expiresAt: Date.now() + 900_000,
      };
      await agent.handle('node.link.authorize', {
        ...shared,
        operations: ['process.run'],
        process: input,
      });
      const command = { ...shared, commandId: id, operation: 'process.run', input };
      const ended = agent.handle('node.link.command', command);
      const deadline = Date.now() + 3000;
      while (!existsSync(started) || !readFileSync(started, 'utf8')) {
        if (Date.now() > deadline) throw new Error('the fixture command did not start');
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      return { pid: Number(readFileSync(started, 'utf8')), ended };
    },
    async disconnect() {
      unregisterByWs(socket);
      await agent.retire();
    },
  };
}
