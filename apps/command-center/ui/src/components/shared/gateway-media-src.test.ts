import assert from 'node:assert/strict';
import test from 'node:test';

import { html, noChange, nothing } from 'lit';
import { PartType } from 'lit/directive.js';
import { unsafeHTML } from 'lit/directives/unsafe-html.js';

import type { ReadyGatePayload } from '@farmslot/protocol';

import {
  clearGatewayMemoryAuth,
  GATEWAY_URL_STORAGE_KEY,
  setGatewayMemoryAuth,
} from '../../gateway-url.js';
import { installFakeGateway } from '../../testing/fake-gateway.js';
import { gatewayApiUrl } from '../../utils/gateway-origin.js';
import { renderReadyPrPreviewTab } from '../workspace/ready-workspace-tab-renderers.js';

import {
  GatewayMedia,
  GatewayMediaDocument,
  gatewayMediaHtml,
  loadDropArtifactGrant,
  loadDropReviewGrant,
  loadGatewayMedia,
  requiresGatewayMediaHeaders,
} from './gateway-media-src.js';

test('person media uses headers, preserves bytes and releases its object URL', async (t) => {
  const token = `fsa_${'a'.repeat(32)}_${'b'.repeat(43)}`;
  setGatewayMemoryAuth({ token }, 'ws://localhost:7777/ws');
  t.after(clearGatewayMemoryAuth);
  const calls: Array<{ url: string; authorization: string | null }> = [];
  const released: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({
      url: String(input),
      authorization: new Headers(init?.headers).get('Authorization'),
    });
    return new Response('image-bytes', { headers: { 'content-type': 'image/png' } });
  });
  let loaded: Blob | undefined;
  t.mock.method(URL, 'createObjectURL', (blob: Blob) => {
    loaded = blob;
    return 'blob:fixture-image';
  });
  t.mock.method(URL, 'revokeObjectURL', (url: string) => {
    released.push(url);
  });
  const url = gatewayApiUrl('/api/file?path=image.png&token=old');
  assert.ok(!url.includes('token='));
  const media = await loadGatewayMedia(url, new AbortController().signal);
  assert.equal(media.url, 'blob:fixture-image');
  assert.equal(await loaded?.text(), 'image-bytes');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].authorization, `Bearer ${token}`);
  assert.ok(!calls[0].url.includes(token));
  media.dispose();
  assert.deepEqual(released, ['blob:fixture-image']);
});

test('unauthenticated and external media keep their existing direct URLs', async () => {
  const abort = new AbortController();
  clearGatewayMemoryAuth();
  assert.equal(
    (await loadGatewayMedia('https://outside.example/image.png', abort.signal)).url,
    'https://outside.example/image.png',
  );
});

for (const auth of [{ token: 'service-fixture' }, { password: 'password-fixture' }]) {
  test(`Markdown media removes URL credentials and uses ${auth.token ? 'Bearer' : 'Basic'} headers`, async (t) => {
    setGatewayMemoryAuth(auth, 'ws://localhost:7777/ws');
    t.after(clearGatewayMemoryAuth);
    const calls: Array<{ url: string; authorization: string | null }> = [];
    t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({
        url: String(input),
        authorization: new Headers(init?.headers).get('Authorization'),
      });
      return new Response('image-bytes', { headers: { 'content-type': 'image/png' } });
    });
    const media = await loadGatewayMedia(
      'http://localhost:7777/api/run-artifact?path=proof.png&bundleDigest=frozen&token=old&password=old',
      new AbortController().signal,
    );
    t.after(media.dispose);
    assert.equal(calls.length, 1);
    assert.equal(
      calls[0].url,
      'http://localhost:7777/api/run-artifact?path=proof.png&bundleDigest=frozen',
    );
    assert.equal(
      calls[0].authorization,
      auth.token ? `Bearer ${auth.token}` : `Basic ${btoa(`:${auth.password}`)}`,
    );
    assert.ok(media.url.startsWith('blob:'));
  });
}

class MediaHarness extends GatewayMedia {
  values: unknown[] = [];
  override setValue(value: unknown): void {
    this.values.push(value);
  }
  disconnect(): void {
    this.disconnected();
  }
}

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

test('run video gives the player a signed URL after a single header-authenticated request', async (t) => {
  const token = 'service-fixture';
  setGatewayMemoryAuth({ token }, 'ws://localhost:7777/ws');
  t.after(clearGatewayMemoryAuth);
  const source = '/api/run-artifact?runId=fixture&path=clip.mp4';
  const signed = `${source}&mediaGrant=fixture-grant`;
  const fetchMock = t.mock.method(
    globalThis,
    'fetch',
    async (url: RequestInfo | URL, init?: RequestInit) => {
      assert.equal(String(url), `http://localhost:7777${source}`);
      assert.equal(init?.method, 'POST');
      assert.equal(new Headers(init?.headers).get('Authorization'), `Bearer ${token}`);
      return Response.json({ url: signed }, { status: 201 });
    },
  );
  t.mock.method(URL, 'createObjectURL', () => assert.fail('Video should stream without a blob'));
  const view = new MediaHarness({
    type: PartType.ATTRIBUTE,
    name: 'src',
    strings: ['', ''],
    tagName: 'VIDEO',
  });
  t.after(() => view.disconnect());
  assert.equal(view.render(`${source}&token=old`, 'video'), nothing);
  await flush();
  assert.deepEqual(view.values, [`http://localhost:7777${signed}`]);
  assert.equal(fetchMock.mock.callCount(), 1);
});

test('cached gateway media waits for restored authentication before making its first request', async (t) => {
  const fake = installFakeGateway(t);
  Object.defineProperty(window, 'location', {
    value: {
      ...location,
      origin: 'http://localhost:1234',
      href: 'http://localhost:1234/',
      pathname: '/',
    },
    configurable: true,
  });
  fake.holdAuth = true;
  const { gateway } = await import('../../gateway-client.js');
  const view = new MediaHarness({
    type: PartType.ATTRIBUTE,
    name: 'src',
    strings: ['', ''],
    tagName: 'VIDEO',
  });
  const cancelled = new MediaHarness({ type: PartType.CHILD });
  fake.beforeRestore = async () => {
    view.disconnect();
    cancelled.disconnect();
    gateway.disconnect();
    clearGatewayMemoryAuth();
  };
  const calls: Array<string | null> = [];
  t.mock.method(globalThis, 'fetch', async (_input: RequestInfo | URL, init?: RequestInit) => {
    calls.push(new Headers(init?.headers).get('Authorization'));
    return new Response('video-bytes', { headers: { 'content-type': 'video/mp4' } });
  });
  t.mock.method(URL, 'createObjectURL', () => 'blob:restored-media');
  t.mock.method(URL, 'revokeObjectURL', () => {});
  await gateway.setAuthCredentials({ token: 'media-fixture' });
  gateway.connect();
  assert.equal(view.render('/api/run-artifact?path=clip.mp4'), nothing);
  cancelled.render('/api/run-artifact?path=closed-clip.mp4');
  for (let i = 0; i < 20; i++) await flush();
  assert.deepEqual(calls, []);
  assert.deepEqual(view.values, []);
  cancelled.disconnect();
  fake.respond('auth.connect', {
    ok: true,
    authMode: 'token',
    principal: {
      id: 'media-owner',
      subjectKind: 'service',
      displayName: 'Media owner',
      roles: [{ role: 'viewer', scope: { kind: 'global' } }],
    },
    capabilities: { workspaceAccess: 'farm' },
  });
  const deadline = Date.now() + 1000;
  while (view.values.length === 0 && Date.now() < deadline)
    await new Promise((resolve) => setTimeout(resolve, 5));
  assert.deepEqual(calls, ['Bearer media-fixture']);
  assert.deepEqual(view.values, ['blob:restored-media']);
  assert.deepEqual(cancelled.values, []);
});

test('Markdown HTML uses the shared document loader and releases it with the view', async (t) => {
  setGatewayMemoryAuth(
    { token: `fsa_${'a'.repeat(32)}_${'b'.repeat(43)}` },
    'ws://localhost:7777/ws',
  );
  t.after(clearGatewayMemoryAuth);
  const input = '<p>Proof</p><img src="/api/run-artifact?path=proof.png">';
  const rewritten = '<p>Proof</p><img src="blob:proof">';
  const calls: string[] = [];
  t.mock.method(GatewayMediaDocument.prototype, 'html', async (value: string) => {
    calls.push(value);
    return rewritten;
  });
  const dispose = t.mock.method(GatewayMediaDocument.prototype, 'dispose', () => {});
  const view = new MediaHarness({ type: PartType.CHILD });
  assert.equal(view.render(input, 'html'), nothing);
  await flush();
  assert.deepEqual(calls, [input]);
  assert.deepEqual(view.values, [unsafeHTML(rewritten)]);
  assert.equal(view.render(input, 'html'), noChange);
  view.disconnect();
  assert.equal(dispose.mock.callCount(), 1);
});

test('closing pending Markdown disposes partial resources and refuses a late update', async (t) => {
  setGatewayMemoryAuth({ token: 'service-fixture' }, 'ws://localhost:7777/ws');
  t.after(clearGatewayMemoryAuth);
  let finish: (value: string) => void = () => assert.fail('document loader not started');
  const pending = new Promise<string>((resolve) => {
    finish = resolve;
  });
  t.mock.method(GatewayMediaDocument.prototype, 'html', () => pending);
  const dispose = t.mock.method(GatewayMediaDocument.prototype, 'dispose', () => {});
  const view = new MediaHarness({ type: PartType.CHILD });
  view.render('<img src="/api/file?path=proof.png">', 'html');
  view.disconnect();
  assert.equal(dispose.mock.callCount(), 1);
  finish('<img src="blob:late">');
  await flush();
  assert.deepEqual(view.values, []);
});

test('the real PR-preview renderer binds Markdown to the authenticated HTML transport', () => {
  const payload: ReadyGatePayload = {
    kind: 'ready',
    branch: 'branch',
    prNumber: null,
    repo: null,
    workerReport: 'Done',
    diffStat: { files: 0, additions: 0, deletions: 0 },
    reviews: [],
    prPackage: {
      id: 'package',
      gatePolicy: { owner: 'human', publishAuthority: 'human', reason: 'Review' },
      publicationTarget: 'draft',
      publicationStatus: 'not_published',
      packageHash: 'a'.repeat(64),
      artifactPath: 'artifacts/pr-package.json',
      branch: 'branch',
      headSha: 'b'.repeat(40),
      diffStat: { files: 0, additions: 0, deletions: 0 },
      draftTitle: 'Title',
      draftBody: 'Body',
      reviewArtifactIds: [],
      createdAt: '2026-10-16T00:00:00Z',
    },
  };
  const markup = '<img src="/api/run-artifact?path=proof.png">';
  const rendered = renderReadyPrPreviewTab({
    payload,
    publicationTarget: 'draft',
    markdown: markup,
    fallback: () => html``,
  });
  const transport = rendered.values.find(
    (value) =>
      typeof value === 'object' &&
      value !== null &&
      '_$litDirective$' in value &&
      value._$litDirective$ === GatewayMedia,
  );
  assert.deepEqual(transport, gatewayMediaHtml(markup));
});

test('placeholder links cannot hide authenticated Markdown', (t) => {
  setGatewayMemoryAuth({ token: 'service-fixture' }, 'ws://localhost:7777/ws');
  t.after(clearGatewayMemoryAuth);
  assert.equal(requiresGatewayMediaHeaders('http://localhost:PORT/#runs'), false);
  assert.equal(requiresGatewayMediaHeaders('http://localhost:${PORT}/#runs'), false);
  assert.equal(requiresGatewayMediaHeaders('/api/file?path=proof.png'), true);
});

test('Markdown text renders before media and survives an unexpected loader failure', async (t) => {
  setGatewayMemoryAuth({ token: 'service-fixture' }, 'ws://localhost:7777/ws');
  t.after(clearGatewayMemoryAuth);
  const safeText = '<p>Review stays readable</p><img alt="Pending image">';
  const input = '<p>Review stays readable</p><img src="/api/file?path=proof.png">';
  t.mock.method(
    GatewayMediaDocument.prototype,
    'html',
    async function (this: GatewayMediaDocument) {
      this.initialHtml = safeText;
      throw new Error('Unexpected document failure');
    },
  );
  t.mock.method(console, 'error', () => {});
  const view = new MediaHarness({ type: PartType.CHILD });
  assert.deepEqual(view.render(input, 'html'), unsafeHTML(safeText));
  await flush();
  assert.deepEqual(view.values, [unsafeHTML(safeText)]);
  assert.equal(view.render(input, 'html'), noChange, 'the failure stays on screen, not reloaded');
  view.disconnect();
});

test('a missing artifact settles: re-rendering its URL does not fetch it again', async (t) => {
  setGatewayMemoryAuth({ token: 'service-fixture' }, 'ws://localhost:7777/ws');
  t.after(clearGatewayMemoryAuth);
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => {
    calls.push(new URL(String(input)).searchParams.get('runId') ?? '');
    return new Response('Artifact was not retained', { status: 404 });
  });
  const errors = t.mock.method(console, 'error', () => {});
  const settle = async () => {
    for (let i = 0; i < 10; i++) await flush();
  };
  const view = new MediaHarness({
    type: PartType.ATTRIBUTE,
    name: 'href',
    strings: ['', ''],
    tagName: 'A',
  });
  const missing = '/api/run-artifact?runId=run-1&path=artifacts/diff.txt';
  assert.equal(view.render(missing), nothing);
  await settle();
  for (let i = 0; i < 5; i++) assert.equal(view.render(missing), noChange);
  await settle();
  assert.deepEqual(calls, ['run-1']);
  assert.deepEqual(view.values, [nothing]);
  assert.equal(errors.mock.callCount(), 1);
  // Another run's link is a new source: it loads once.
  view.render('/api/run-artifact?runId=run-2&path=artifacts/diff.txt');
  await settle();
  assert.deepEqual(calls, ['run-1', 'run-2']);
  // The view mounting again loads it once more.
  view.disconnect();
  view.render(missing);
  await settle();
  assert.deepEqual(calls, ['run-1', 'run-2', 'run-1']);
});

test('loadDropArtifactGrant asks /api/drops/:id/grant only and refuses /clips/ grant URLs', async (t) => {
  setGatewayMemoryAuth({ token: 'service-fixture' }, 'ws://localhost:7777/ws');
  t.after(clearGatewayMemoryAuth);
  const endpoints: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const pathname = new URL(String(input)).pathname;
    endpoints.push(`${init?.method ?? 'GET'} ${pathname}`);
    if (pathname === '/api/drops/art-1/grant') {
      return new Response('Not found', { status: 404 });
    }
    if (pathname === '/api/drops/art-3/grant') {
      return new Response(
        JSON.stringify({
          contentUrl: '/api/clips/art-3/content?_fs_clip=tok-c',
          viewerUrl: '/clips/farm-board?_fs_clip=tok-v',
        }),
        { status: 201, headers: { 'content-type': 'application/json' } },
      );
    }
    if (pathname === '/api/drops/art-2/grant') {
      return new Response(
        JSON.stringify({
          contentUrl: '/api/drops/art-2/content?_fs_drop=tok-c2',
          viewerUrl: '/drops/live-board?_fs_drop=tok-v2',
        }),
        { status: 201, headers: { 'content-type': 'application/json' } },
      );
    }
    return new Response('Unexpected', { status: 500 });
  });

  const controller = new AbortController();
  await assert.rejects(
    loadDropArtifactGrant({ id: 'art-1', slug: 'farm-board' }, controller.signal),
    /Could not open drop artifact \(404\)/,
  );
  assert.deepEqual(endpoints, ['POST /api/drops/art-1/grant']);
  await assert.rejects(
    loadDropArtifactGrant({ id: 'art-3', slug: 'farm-board' }, controller.signal),
    /invalid drop artifact URL/,
  );

  endpoints.length = 0;
  const modernGrant = await loadDropArtifactGrant(
    { id: 'art-2', slug: 'live-board' },
    controller.signal,
  );
  assert.deepEqual(endpoints, ['POST /api/drops/art-2/grant']);
  assert.equal(
    modernGrant.contentUrl,
    'http://localhost:7777/api/drops/art-2/content?_fs_drop=tok-c2',
  );
  assert.equal(modernGrant.viewerUrl, 'http://localhost:7777/drops/live-board?_fs_drop=tok-v2');
});

test('loadDropReviewGrant takes only this load: its drop, version, page and review URL', async (t) => {
  const token = 'service-fixture';
  setGatewayMemoryAuth({ token }, 'ws://localhost:7777/ws');
  t.after(clearGatewayMemoryAuth);
  const drop = { id: 'art-1', sha256: 'a'.repeat(64) };
  const page = 'http://localhost:5174';
  const good = {
    reviewUrl: '/api/drops/art-1/review?_fs_drop=tok',
    dropId: drop.id,
    sha256: drop.sha256,
    nonce: 'n'.repeat(32),
    parentOrigin: page,
  };
  let answer = Response.json(good, { status: 201 });
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const authorization = new Headers(init?.headers).get('Authorization');
    calls.push(`${init?.method} ${String(input)} ${authorization}`);
    return answer;
  });
  const load = () => loadDropReviewGrant(drop, new AbortController().signal, page);

  assert.deepEqual(await load(), { ...good, reviewUrl: `http://localhost:7777${good.reviewUrl}` });
  assert.deepEqual(calls, [`POST http://localhost:7777/api/drops/art-1/review Bearer ${token}`]);

  answer = new Response('No', { status: 415 });
  await assert.rejects(load, /Could not open the static copy \(415\)/);
  for (const [change, expected] of [
    [{ reviewUrl: 'https://evil.example/api/drops/art-1/review?_fs_drop=tok' }, /invalid/],
    [{ reviewUrl: '/api/drops/art-1/content?_fs_drop=tok' }, /invalid/],
    [{ reviewUrl: '/api/drops/art-1/review' }, /invalid/],
    [{ reviewUrl: '/api/drops/art-1/review?_fs_drop=tok&token=x' }, /invalid/],
    [{ parentOrigin: 'http://localhost:9999' }, /invalid/],
    [{ extra: 1 }, /invalid/],
    [{ dropId: 'art-2' }, /just updated/],
    [{ sha256: 'b'.repeat(64) }, /just updated/],
  ] as const) {
    answer = Response.json({ ...good, ...change }, { status: 201 });
    await assert.rejects(load, expected, JSON.stringify(change));
  }
});

test('a drop grant that arrives after the gateway changed is refused, for both kinds', async (t) => {
  t.after(clearGatewayMemoryAuth);
  const store = new Map<string, string>();
  const before = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  t.after(() => {
    if (before) Object.defineProperty(globalThis, 'localStorage', before);
    else Reflect.deleteProperty(globalThis, 'localStorage');
  });
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: { getItem: (key: string) => store.get(key) ?? null },
  });
  const signal = new AbortController().signal;
  const drop = { id: 'art-1', sha256: 'a'.repeat(64) };
  t.mock.method(globalThis, 'fetch', async () => {
    // Another tab switches gateways while the first one answers.
    store.set(GATEWAY_URL_STORAGE_KEY, 'ws://localhost:9999/ws');
    return Response.json({
      contentUrl: '/api/drops/art-1/content?_fs_drop=c',
      viewerUrl: '/drops/art-1?_fs_drop=v',
    });
  });
  for (const load of [
    () => loadDropArtifactGrant({ id: drop.id }, signal),
    () => loadDropReviewGrant(drop, signal, 'http://localhost:5174'),
  ]) {
    store.clear();
    setGatewayMemoryAuth({ token: 'service-fixture' }, 'ws://localhost:7777/ws');
    await assert.rejects(load, /The gateway changed/);
  }
});
