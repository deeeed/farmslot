// One person's app for the session list proof: the shared client cache on a slow link of its own.
import net, { type AddressInfo } from 'node:net';
import { performance } from 'node:perf_hooks';

import {
  createGatewayResourceCache,
  createResourceCacheTransport,
  nativeObservationQuery,
  requestResourceRead,
  type ResourceStoreIdentity,
} from '../../../../packages/protocol/src/client-cache/index.js';
import type {
  GatewayAuthConnectResult,
  NativeSessionListReply,
  NativeSessionListResult,
} from '../../../../packages/protocol/src/index.js';
import { poll } from '../../lib/isolated-stack.mjs';

export const MBITS = Number(process.env.SESSION_LIST_MBITS ?? 2);
export const LIST = 'native.session.list';
/** What stops every app opened here, in order. */
export const closers: Array<() => unknown> = [];

/** Relays to the gateway, passing on its replies at `MBITS` and counting them. */
async function slowLink(port: number) {
  // `cutAt` drops the link once, right after passing on this text.
  const link = { url: '', received: 0, cutAt: '', drop: () => {} };
  const open = new Set<net.Socket>();
  const server = net.createServer((viewer) => {
    const gateway = net.connect(port, '127.0.0.1');
    const queue: Buffer[] = [];
    let waiting = 0;
    let budget = 0;
    let last = performance.now();
    gateway.on('data', (chunk) => {
      queue.push(chunk);
      waiting += chunk.length;
      if (waiting > 256 * 1024) gateway.pause();
    });
    viewer.pipe(gateway);
    open.add(viewer);
    const end = () => {
      clearInterval(timer);
      open.delete(viewer);
      viewer.destroySoon();
      gateway.destroy();
    };
    const timer = setInterval(() => {
      const now = performance.now();
      const rate = (MBITS * 1e6) / 8_000;
      budget = Math.min(budget + (now - last) * rate, rate * 50);
      last = now;
      while (queue.length && budget >= 1) {
        const chunk = queue.shift()!;
        const cut = link.cutAt ? chunk.indexOf(link.cutAt) : -1;
        if (cut >= 0) {
          viewer.write(chunk.subarray(0, cut + link.cutAt.length));
          link.cutAt = '';
          end();
          return;
        }
        const part = chunk.subarray(0, Math.floor(budget));
        viewer.write(part);
        if (part.length < chunk.length) queue.unshift(chunk.subarray(part.length));
        budget -= part.length;
        waiting -= part.length;
        link.received += part.length;
      }
      if (waiting < 128 * 1024) gateway.resume();
    }, 5);
    for (const side of [viewer, gateway]) side.on('close', end).on('error', end);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  link.url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}`;
  link.drop = () => open.forEach((socket) => socket.destroy());
  closers.push(() => {
    link.drop();
    server.close();
  });
  return link;
}

type Reply = { ok: boolean; payload: unknown; error?: { code: string }; resourceState?: never };

/** One person's app: the shared cache on a socket of its own. */
export async function openApp(port: number, token: string) {
  const link = await slowLink(port);
  let socket: WebSocket | undefined;
  let authentication: GatewayAuthConnectResult | undefined;
  let lastVerified: ResourceStoreIdentity | undefined;
  let connections = 0;
  let requests = 0;
  const waiting = new Map<string, (reply: Reply) => void>();
  const events = new Map<string, Set<(payload: unknown) => void>>();
  const changed = new Set<() => void>();
  const lists: NativeSessionListReply[] = [];
  const send = async (method: string, params: unknown, observed = false) => {
    const id = String(++requests);
    const reply = await new Promise<Reply>((resolve) => {
      waiting.set(id, resolve);
      socket!.send(
        JSON.stringify({
          ...{ type: 'req', id, method, params },
          ...(observed ? { resourceRead: { version: 1 } } : {}),
        }),
      );
    });
    if (!reply.ok) throw Object.assign(new Error(JSON.stringify(reply.error)), reply.error);
    if (method === LIST && observed) lists.push(reply.payload as NativeSessionListReply);
    return reply;
  };
  const connect = async (to = link.url) => {
    const next = new WebSocket(to);
    await new Promise((resolve, reject) => {
      next.onopen = resolve;
      next.onerror = () => reject(new Error('The link did not open'));
    });
    socket = next;
    next.onmessage = ({ data }) => {
      const frame = JSON.parse(String(data));
      if (frame.type === 'res') {
        waiting.get(frame.id)?.(frame);
        waiting.delete(frame.id);
      } else for (const listener of events.get(frame.event) ?? []) listener(frame.payload);
    };
    next.onclose = () => {
      authentication = undefined;
      for (const settle of waiting.values())
        settle({ ok: false, payload: undefined, error: { code: 'DISCONNECTED' } });
      waiting.clear();
      changed.forEach((listener) => listener());
    };
    const auth = await send('auth.connect', { clientKind: 'ui', clientName: 'proof', token });
    authentication = auth.payload as GatewayAuthConnectResult;
    connections++;
    // As the apps do: while the link is down, the held data still belongs to this person.
    const { authMode, scope, authority } = transport.getConnection();
    if (authority) lastVerified = { authMode, metadata: { scope, authority } };
    changed.forEach((listener) => listener());
  };
  const transport = createResourceCacheTransport(
    {
      requestResource: <T,>(method: Parameters<typeof requestResourceRead>[0], params: unknown) =>
        requestResourceRead<T>(method, params, async <R,>(observed: boolean) => {
          const { payload, resourceState } = await send(method, params, observed);
          return (observed ? { data: payload, resourceState } : payload) as R;
        }),
      subscribe: (event, listener) => {
        events.set(event, (events.get(event) ?? new Set()).add(listener));
        return () => events.get(event)!.delete(listener);
      },
      onConnectionChange: (listener) => {
        changed.add(listener);
        return () => changed.delete(listener);
      },
      reconnect: () => {},
    },
    () => ({
      id: connections,
      connected: authentication !== undefined,
      gatewayUrl: `ws://127.0.0.1:${port}`,
      ...(authentication ? { authentication } : { lastVerified }),
    }),
  );
  await connect();
  const cache = createGatewayResourceCache({ transport });
  const reader = authentication!.principal!.id;
  const query = nativeObservationQuery<NativeSessionListResult>(LIST, {}, reader);
  closers.push(
    cache.observe(query, () => {}),
    () => cache.dispose(),
    () => socket?.close(),
  );
  return {
    ...{ link, lists, reader, connect },
    held: () => cache.read(query).data,
    ready: () => cache.read(query).status === 'ready',
    connected: () => authentication !== undefined,
    reopen: async () => {
      link.drop();
      await poll('the link to close', async () => (authentication ? undefined : true), 10_000);
      await connect();
    },
    ask: async (params: unknown) => (await send(LIST, params)).payload as NativeSessionListReply,
    /** How long the list, and a small read sent right behind it, take now. */
    time: async (params: unknown) => {
      const before = link.received;
      const start = performance.now();
      const list = send(LIST, params).then(() => performance.now() - start);
      await send('gateway.ping', {}).catch(() => undefined);
      const behindMs = Math.round(performance.now() - start);
      return { listMs: Math.round(await list), behindMs, bytes: link.received - before };
    },
  };
}
