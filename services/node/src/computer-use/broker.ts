// broker.ts: the only way a recipe reaches the driver: one private socket, open during a lease.
import { rm } from 'node:fs/promises';
import net from 'node:net';

import {
  type ComputerUseBrokerReply,
  type ComputerUseBrokerRequest,
  isComputerUseTool,
} from '@farmslot/protocol';

const REQUEST_LIMIT_BYTES = 256 * 1024;

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('expected a JSON object');
  return value as Record<string, unknown>;
}

function parseRequest(line: string): ComputerUseBrokerRequest {
  const raw = record(JSON.parse(line));
  const { op, projectRoot, tool } = raw;
  if (typeof projectRoot !== 'string') throw new Error('projectRoot is required');
  if (op === 'status') return { op, projectRoot };
  if (op !== 'call' || !isComputerUseTool(tool)) throw new Error('unknown computer-use request');
  const element = raw.element === undefined ? undefined : record(raw.element);
  return {
    op,
    projectRoot,
    tool,
    args: record(raw.args),
    ...(element
      ? {
          element: {
            ...(typeof element.automationId === 'string'
              ? { automationId: element.automationId }
              : {}),
            ...(typeof element.role === 'string' ? { role: element.role } : {}),
          },
        }
      : {}),
  };
}

export interface Broker {
  close(): Promise<void>;
}

export async function openBroker(
  socketPath: string,
  answer: (request: ComputerUseBrokerRequest) => Promise<ComputerUseBrokerReply>,
): Promise<Broker> {
  await rm(socketPath, { force: true });
  /** Connections that have not sent a whole request yet. */
  const waiting = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    waiting.add(socket);
    socket.once('close', () => waiting.delete(socket));
    socket.on('error', (error) => console.warn(`[computer-use] recipe socket: ${error.message}`));
    let buffer = '';
    const onData = (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      const end = buffer.indexOf('\n');
      if (end < 0) {
        if (buffer.length > REQUEST_LIMIT_BYTES) socket.destroy();
        return;
      }
      socket.off('data', onData);
      waiting.delete(socket);
      void Promise.resolve()
        .then(() => answer(parseRequest(buffer.slice(0, end))))
        .catch(
          (error: Error): ComputerUseBrokerReply => ({
            ok: false,
            code: 'COMPUTER_USE_FAILED',
            message: error.message,
          }),
        )
        .then((reply) => socket.end(`${JSON.stringify(reply)}\n`));
    };
    socket.on('data', onData);
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, resolve);
  });
  return {
    async close() {
      server.close();
      // A call in progress still gets its reply, which says why the lease ended.
      for (const socket of waiting) socket.destroy();
      await rm(socketPath, { force: true });
    },
  };
}
