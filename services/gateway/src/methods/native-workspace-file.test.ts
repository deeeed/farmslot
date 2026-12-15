import assert from 'node:assert/strict';
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import http, { type Server } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  createGatewayAuthRuntime,
  type GatewayAuthRuntime,
  initializeGatewayIdentity,
} from '../security/auth.js';

import {
  createNativeWorkspaceMediaGrants,
  type NativeWorkspaceFileDeps,
  REMOTE_MEDIA_RANGE_WINDOW_BYTES,
  serveNativeWorkspaceFileRequest,
} from './native-workspace-file.js';

async function startTestServer(
  runtime: GatewayAuthRuntime,
  deps: NativeWorkspaceFileDeps,
): Promise<{ server: Server; baseUrl: string }> {
  const server = http.createServer((req, res) => {
    void serveNativeWorkspaceFileRequest(req, res, runtime, deps);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert(address && typeof address === 'object');
  return { server, baseUrl: `http://127.0.0.1:${address.port}` };
}

function createSoloRuntime(home: string): GatewayAuthRuntime {
  return createGatewayAuthRuntime({
    FARMSLOT_HOME: home,
    GATEWAY_HOST: '127.0.0.1',
  });
}

function createActivatedRuntime(home: string): {
  runtime: GatewayAuthRuntime;
  adminToken: string;
} {
  const runtime = createGatewayAuthRuntime({
    FARMSLOT_HOME: home,
    GATEWAY_HOST: '127.0.0.1',
  });
  initializeGatewayIdentity(runtime, { host: '127.0.0.1' });
  const admin = runtime.writer.createPrincipal({ type: 'service', displayName: 'test-admin' }, [
    { role: 'admin', scope: { kind: 'global' } },
  ]);
  const issued = runtime.writer.issueCredential(admin.id, 'test-client');
  return { runtime, adminToken: issued.secret };
}

test('serves local .wav and .mp4 with 206 Partial Content byte-range seeking and security headers', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'native-ws-media-local-'));
  const home = path.join(root, 'home');
  const cwd = path.join(root, 'repo');
  await writeFile(path.join(root, 'outside.wav'), Buffer.from('OUTSIDE-SECRET'));
  await import('node:fs/promises').then(async ({ mkdir }) => {
    await mkdir(home, { recursive: true });
    await mkdir(cwd, { recursive: true });
  });
  t.after(() => rm(root, { recursive: true, force: true }));

  const wavBytes = Buffer.from('RIFF0123456789WAVEfmt-audio-payload');
  const mp4Bytes = Buffer.from('00000018ftypmp42-video-payload-bytes');
  await writeFile(path.join(cwd, 'clip.wav'), wavBytes);
  await writeFile(path.join(cwd, 'demo.mp4'), mp4Bytes);
  await writeFile(path.join(cwd, 'notes.txt'), 'plain text');
  await writeFile(path.join(cwd, 'icon.svg'), '<svg/>');
  await symlink(path.join(root, 'outside.wav'), path.join(cwd, 'escape.wav'));

  const runtime = await createSoloRuntime(home);
  const { server, baseUrl } = await startTestServer(runtime, {
    resolveSession: async () => ({ id: 'sess-1', cwd, executionNodeId: 'local' }),
  });
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));

  // Full 200 read for .wav
  const full = await fetch(
    `${baseUrl}/api/native-workspace-file?sessionId=sess-1&executionNodeId=local&path=clip.wav`,
  );
  assert.equal(full.status, 200);
  assert.equal(full.headers.get('content-type'), 'audio/wav');
  assert.equal(full.headers.get('accept-ranges'), 'bytes');
  assert.equal(full.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(full.headers.get('cache-control'), 'private, no-store');
  assert.deepEqual(Buffer.from(await full.arrayBuffer()), wavBytes);

  // Byte-range 206 read for .wav
  const wavRange = await fetch(
    `${baseUrl}/api/native-workspace-file?sessionId=sess-1&executionNodeId=local&path=clip.wav`,
    { headers: { Range: 'bytes=4-13' } },
  );
  assert.equal(wavRange.status, 206);
  assert.equal(wavRange.headers.get('content-range'), `bytes 4-13/${wavBytes.length}`);
  assert.equal(wavRange.headers.get('content-type'), 'audio/wav');
  assert.equal(wavRange.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(await wavRange.text(), '0123456789');

  // Byte-range 206 read for .mp4
  const mp4Range = await fetch(
    `${baseUrl}/api/native-workspace-file?sessionId=sess-1&executionNodeId=local&path=demo.mp4`,
    { headers: { Range: 'bytes=8-15' } },
  );
  assert.equal(mp4Range.status, 206);
  assert.equal(mp4Range.headers.get('content-type'), 'video/mp4');
  assert.equal(await mp4Range.text(), 'ftypmp42');

  // Traversal and symlink rejected with 403
  const traversal = await fetch(
    `${baseUrl}/api/native-workspace-file?sessionId=sess-1&path=../outside.wav`,
  );
  assert.equal(traversal.status, 403);

  const linkRes = await fetch(
    `${baseUrl}/api/native-workspace-file?sessionId=sess-1&path=escape.wav`,
  );
  assert.equal(linkRes.status, 403);

  // Non-media and SVG rejected with 415
  const textRes = await fetch(
    `${baseUrl}/api/native-workspace-file?sessionId=sess-1&path=notes.txt`,
  );
  assert.equal(textRes.status, 415);

  const svgRes = await fetch(`${baseUrl}/api/native-workspace-file?sessionId=sess-1&path=icon.svg`);
  assert.equal(svgRes.status, 415);
});

test('enforces authentication and supports signed short-lived mediaGrant URLs for Range playback', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'native-ws-media-auth-'));
  const home = path.join(root, 'home');
  const cwd = path.join(root, 'repo');
  await import('node:fs/promises').then(async ({ mkdir }) => {
    await mkdir(home, { recursive: true });
    await mkdir(cwd, { recursive: true });
  });
  t.after(() => rm(root, { recursive: true, force: true }));

  const audioBytes = Buffer.from('OggS-opus-stream-bytes');
  await writeFile(path.join(cwd, 'memo.opus'), audioBytes);

  const { runtime, adminToken } = await createActivatedRuntime(home);
  const grants = createNativeWorkspaceMediaGrants();
  const { server, baseUrl } = await startTestServer(runtime, {
    resolveSession: async () => ({ id: 'sess-1', cwd, executionNodeId: 'local' }),
    grants,
  });
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));

  const endpoint = `${baseUrl}/api/native-workspace-file?sessionId=sess-1&executionNodeId=local&path=memo.opus`;

  // Unauthenticated GET fails with 401
  const unauth = await fetch(endpoint);
  assert.equal(unauth.status, 401);

  // Authenticated POST issues a short-lived signed mediaGrant URL
  const grantRes = await fetch(endpoint, {
    method: 'POST',
    headers: { Authorization: `Bearer ${adminToken}` },
  });
  assert.equal(grantRes.status, 201);
  const { url: grantedPath } = (await grantRes.json()) as { url: string };
  assert.match(grantedPath, /mediaGrant=/);

  // Browser <audio> GET with mediaGrant (no Authorization header) streams 206 Partial Content
  const ranged = await fetch(`${baseUrl}${grantedPath}`, {
    headers: { Range: 'bytes=0-8' },
  });
  assert.equal(ranged.status, 206);
  assert.equal(ranged.headers.get('content-type'), 'audio/opus');
  assert.equal(await ranged.text(), 'OggS-opus');

  // Tampered grant rejected with 401
  const tampered = await fetch(`${baseUrl}${grantedPath.replace('memo.opus', 'other.opus')}`);
  assert.equal(tampered.status, 401);
});

test('streams remote node media via chunked fs.stat and fs.readChunk for both 206 and 200', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'native-ws-media-remote-'));
  const home = path.join(root, 'home');
  await import('node:fs/promises').then(({ mkdir }) => mkdir(home, { recursive: true }));
  t.after(() => rm(root, { recursive: true, force: true }));

  const remotePayload = Buffer.from('REMOTE-AUDIO-DATA-0123456789');
  const runtime = await createSoloRuntime(home);
  const { server, baseUrl } = await startTestServer(runtime, {
    resolveSession: async () => ({
      id: 'sess-r',
      cwd: '/Users/dev/project',
      executionNodeId: 'macpro',
    }),
    remoteRequest: async (machine, method, rawParams) => {
      assert.equal(machine, 'macpro');
      const params = rawParams as {
        root: string;
        relPath: string;
        offset?: number;
        length?: number;
      };
      assert.equal(params.root, '/Users/dev/project');
      assert.equal(params.relPath, 'out/test.mp3');
      if (method === 'fs.stat') return { size: remotePayload.length };
      if (method === 'fs.readChunk') {
        const start = params.offset ?? 0;
        const slice = remotePayload.subarray(start, start + (params.length ?? 0));
        return { offset: start, bytesRead: slice.length, content: slice.toString('base64') };
      }
      throw new Error(`Unexpected method ${method}`);
    },
  });
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));

  const rangeRes = await fetch(
    `${baseUrl}/api/native-workspace-file?sessionId=sess-r&executionNodeId=macpro&path=out/test.mp3`,
    { headers: { Range: 'bytes=7-11' } },
  );
  assert.equal(rangeRes.status, 206);
  assert.equal(rangeRes.headers.get('content-type'), 'audio/mpeg');
  assert.equal(rangeRes.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(await rangeRes.text(), 'AUDIO');

  const fullRes = await fetch(
    `${baseUrl}/api/native-workspace-file?sessionId=sess-r&executionNodeId=macpro&path=out/test.mp3`,
  );
  assert.equal(fullRes.status, 200);
  assert.deepEqual(Buffer.from(await fullRes.arrayBuffer()), remotePayload);
});

test('clamps open-ended Range bytes=0- on 30 MiB remote video to a streaming 206 window and rejects remote directory symlinks', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'native-ws-media-remote-edge-'));
  const home = path.join(root, 'home');
  const workspace = path.join(root, 'workspace');
  const outside = path.join(root, 'outside');
  await import('node:fs/promises').then(async ({ mkdir }) => {
    await mkdir(home, { recursive: true });
    await mkdir(workspace, { recursive: true });
    await mkdir(outside, { recursive: true });
    await mkdir(path.join(workspace, 'dir.mp4'), { recursive: true });
  });
  t.after(() => rm(root, { recursive: true, force: true }));

  await writeFile(path.join(outside, 'secret.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  await symlink(outside, path.join(workspace, 'pics'));

  const { fsReadChunk, fsStat } = await import('../../../node/src/commands/fs.js');
  const total30MiB = 30 * 1024 * 1024;
  const runtime = createSoloRuntime(home);
  const { server, baseUrl } = await startTestServer(runtime, {
    resolveSession: async () => ({ id: 'sess-r2', cwd: workspace, executionNodeId: 'macpro' }),
    remoteRequest: async (_machine, method, rawParams) => {
      const params = rawParams as {
        root: string;
        relPath: string;
        noSymlinks?: boolean;
        offset?: number;
        length?: number;
      };
      assert.equal(params.noSymlinks, true);
      if (params.relPath === 'big.mp4') {
        if (method === 'fs.stat')
          return { size: total30MiB, isFile: true, isDirectory: false, mtimeMs: 0 };
        if (method === 'fs.readChunk') {
          const start = params.offset ?? 0;
          const length = params.length ?? 0;
          return {
            fileIdentity: '1:1',
            offset: start,
            bytesRead: length,
            size: total30MiB,
            eof: start + length >= total30MiB,
            encoding: 'base64',
            content: Buffer.alloc(length, 0x5a).toString('base64'),
          };
        }
      }
      if (method === 'fs.stat') return fsStat(params);
      if (method === 'fs.readChunk') {
        return fsReadChunk({
          root: params.root,
          relPath: params.relPath,
          noSymlinks: params.noSymlinks,
          offset: params.offset ?? 0,
          length: params.length ?? 0,
        });
      }
      throw new Error(`Unexpected method ${method}`);
    },
  });
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));

  // 30 MiB open-ended Range: bytes=0- returns 206 with clamped 2 MiB window (never 413!)
  const bigRes = await fetch(
    `${baseUrl}/api/native-workspace-file?sessionId=sess-r2&executionNodeId=macpro&path=big.mp4`,
    { headers: { Range: 'bytes=0-' } },
  );
  assert.equal(bigRes.status, 206);
  assert.equal(
    bigRes.headers.get('content-range'),
    `bytes 0-${REMOTE_MEDIA_RANGE_WINDOW_BYTES - 1}/${total30MiB}`,
  );
  assert.equal(bigRes.headers.get('x-content-type-options'), 'nosniff');
  assert.equal((await bigRes.arrayBuffer()).byteLength, REMOTE_MEDIA_RANGE_WINDOW_BYTES);

  // Directory symlink on remote node is rejected with 403
  const dirSymlinkRes = await fetch(
    `${baseUrl}/api/native-workspace-file?sessionId=sess-r2&executionNodeId=macpro&path=pics/secret.png`,
  );
  assert.equal(dirSymlinkRes.status, 403);

  // Directory named *.mp4 is rejected with 400
  const dirAsVideoRes = await fetch(
    `${baseUrl}/api/native-workspace-file?sessionId=sess-r2&executionNodeId=macpro&path=dir.mp4`,
  );
  assert.equal(dirAsVideoRes.status, 400);
});

test('external media streaming enforces registered slots and the admin Bypass folder allowlist', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'native-ws-media-ext-'));
  const home = path.join(root, 'home');
  const cwd = path.join(root, 'slot-a');
  const slotB = path.join(root, 'slot-b');
  const extDir = path.join(root, 'tmp-runs');
  await import('node:fs/promises').then(async ({ mkdir }) => {
    await mkdir(home, { recursive: true });
    await mkdir(cwd, { recursive: true });
    await mkdir(slotB, { recursive: true });
    await mkdir(extDir, { recursive: true });
  });
  t.after(() => rm(root, { recursive: true, force: true }));

  const slotPng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const extWav = Buffer.from('RIFF-EXTERNAL-AUDIO-PAYLOAD');
  const fakePngTarget = path.join(extDir, 'notes.txt');
  const fakePngLink = path.join(extDir, 'disguised.png');
  await writeFile(path.join(slotB, 'capture.png'), slotPng);
  await writeFile(path.join(extDir, 'clip.wav'), extWav);
  await writeFile(fakePngTarget, 'plain text');
  await symlink(fakePngTarget, fakePngLink);

  let approvalMode: 'ask' | 'bypass' = 'ask';
  let allowedFolders: string[] = [];
  const runtime = createSoloRuntime(home);
  const { server, baseUrl } = await startTestServer(runtime, {
    resolveSession: async () => ({ id: 'sess-ext', cwd, executionNodeId: 'local', approvalMode }),
    externalWorkspaceDeps: {
      resolveHomeDir: async () => root,
      listSlotRoots: async () => [{ slotId: 'slot-b', root: slotB }],
      readExternalFileSettings: async () => ({ externalFileAllowlistRoots: allowedFolders }),
    },
  });
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));

  // Layer 1: registered slot media streams in ask (non-bypass) mode.
  const slotRes = await fetch(
    `${baseUrl}/api/native-workspace-file?sessionId=sess-ext&executionNodeId=local&external=1&path=${encodeURIComponent(path.join(slotB, 'capture.png'))}`,
  );
  assert.equal(slotRes.status, 200);
  assert.equal(slotRes.headers.get('content-type'), 'image/png');
  assert.deepEqual(Buffer.from(await slotRes.arrayBuffer()), slotPng);

  // Layer 2: arbitrary external media refused in ask mode.
  const deniedAsk = await fetch(
    `${baseUrl}/api/native-workspace-file?sessionId=sess-ext&executionNodeId=local&external=1&path=${encodeURIComponent(path.join(extDir, 'clip.wav'))}`,
  );
  assert.equal(deniedAsk.status, 403);

  approvalMode = 'bypass';
  const mediaUrl = `${baseUrl}/api/native-workspace-file?sessionId=sess-ext&executionNodeId=local&external=1&path=${encodeURIComponent(path.join(extDir, 'clip.wav'))}`;
  const deniedEmpty = await fetch(mediaUrl);
  assert.equal(deniedEmpty.status, 403);
  assert.match(await deniedEmpty.text(), /Settings.*External file folders/);
  allowedFolders = [extDir];
  const okBypass = await fetch(mediaUrl, { headers: { Range: 'bytes=5-12' } });
  assert.equal(okBypass.status, 206);
  assert.equal(await okBypass.text(), 'EXTERNAL');

  // Symlink disguised as .png pointing to .txt is rejected with 415.
  const disguisedRes = await fetch(
    `${baseUrl}/api/native-workspace-file?sessionId=sess-ext&executionNodeId=local&external=1&path=${encodeURIComponent(fakePngLink)}`,
  );
  assert.equal(disguisedRes.status, 415);
});
