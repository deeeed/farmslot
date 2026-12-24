// One page on 127.0.0.1 that a browser sends a result back to.
import { createServer, type ServerResponse } from 'node:http';

export interface LoopbackPage {
  /** `http://127.0.0.1:<port>` */
  origin: string;
  /** The query of the first request for the expected path, or a rejection after the timeout. */
  result: Promise<URLSearchParams>;
  close(): void;
}

export function sendPage(res: ServerResponse, status: number, html: string): void {
  res.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
  });
  res.end(`<!doctype html><title>Farmslot</title>${html}`);
}

/**
 * Listens before anything opens the browser. `start` serves the root page, when the flow needs one
 * there; every other path is refused.
 */
export async function openLoopbackPage(options: {
  path: string;
  timeoutMs: number;
  accept: (query: URLSearchParams) => boolean;
  done: string;
  start?: (origin: string) => string;
}): Promise<LoopbackPage> {
  let origin = '';
  let settle: (query: URLSearchParams) => void = () => {};
  let fail: (error: Error) => void = () => {};
  const result = new Promise<URLSearchParams>((resolve, reject) => {
    settle = resolve;
    fail = reject;
  });
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', origin);
    if (req.method !== 'GET') return sendPage(res, 405, '');
    if (url.pathname === '/' && options.start) return sendPage(res, 200, options.start(origin));
    if (url.pathname !== options.path || !options.accept(url.searchParams))
      return sendPage(res, 404, '');
    sendPage(res, 200, `<p>${options.done}</p>`);
    settle(url.searchParams);
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Could not open a local page.');
  origin = `http://127.0.0.1:${address.port}`;
  const timer = setTimeout(
    () => fail(new Error('Nothing came back from the browser in time. Run the command again.')),
    options.timeoutMs,
  );
  return {
    origin,
    result,
    close: () => {
      clearTimeout(timer);
      server.close();
      server.closeIdleConnections();
    },
  };
}
