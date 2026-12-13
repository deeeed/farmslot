import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { WebSocketServer } from 'ws';

import {
  pidListeningOnPort,
  resolveRecordingTarget,
  resolveRunRecordingTarget,
} from './recording-target.mjs';
import {
  COMMAND_CENTER_RECIPE_SOURCE,
  commandCenterActionManifest,
  resolveCommandCenterRecipeTrust,
  withCapturableRecordingTarget,
} from './run-recipe.mjs';

describe('recipe trust provenance', () => {
  it('marks direct Command Center recipes as trusted operator input', () => {
    assert.deepEqual(COMMAND_CENTER_RECIPE_SOURCE, {
      kind: 'operator',
      trust: 'trusted',
      name: '@farmslot/command-center',
    });
  });

  it('preserves inherited untrusted recipe provenance and approval', () => {
    assert.deepEqual(
      resolveCommandCenterRecipeTrust({
        FARMSLOT_RECIPE_SOURCE_TRUST: 'untrusted',
        FARMSLOT_RECIPE_SOURCE_KIND: 'task',
        FARMSLOT_RECIPE_SOURCE_NAME: 'pr-body',
        FARMSLOT_RECIPE_APPROVE_PLAN: 'sha256:approved',
      }),
      {
        source: { trust: 'untrusted', kind: 'task', name: 'pr-body' },
        approval: { planDigest: 'sha256:approved' },
      },
    );
  });
});

// Regression: the recipe video recorder used to pick a window by the shared default
// title "Farmslot Command Center". That title belongs to every slot's UI and the
// operator's own browser tabs, so it captured the wrong slot (e.g. ff-2's recipe video
// showed mme-5). The fix anchors on the recipe's own cdpPort Chrome and only honors an
// EXPLICIT window name.
describe('resolveRecordingTarget', () => {
  const base = {
    recordPid: 0,
    recordWindowName: '',
    recordAppName: 'Google Chrome',
    cdpPort: 9324,
  };

  it('anchors on the cdpPort Chrome and never matches a window by the shared default title', async () => {
    let captureCalled = false;
    const target = await resolveRecordingTarget(base, {
      pidListeningOnPort: async (port) => {
        assert.equal(port, 9324);
        return 4242;
      },
      resolveCaptureHelperTarget: async () => {
        captureCalled = true;
        return { selected: { id: '99' } };
      },
    });
    assert.deepEqual(target, { kind: 'pid', pid: 4242 });
    assert.equal(captureCalled, false);
  });

  it('uses an explicit window name when it matches', async () => {
    const target = await resolveRecordingTarget(
      { ...base, recordWindowName: 'macwork-ff-2' },
      {
        pidListeningOnPort: async () => 4242,
        resolveCaptureHelperTarget: async (args) => {
          assert.ok(args.includes('macwork-ff-2'));
          return { selected: { id: '77' } };
        },
      },
    );
    assert.deepEqual(target, { kind: 'window-id', windowId: '77' });
  });

  it('falls back to the cdpPort Chrome when an explicit window name has no match', async () => {
    const target = await resolveRecordingTarget(
      { ...base, recordWindowName: 'macwork-ff-2' },
      {
        pidListeningOnPort: async () => 4242,
        resolveCaptureHelperTarget: async () => ({ selected: null }),
      },
    );
    assert.deepEqual(target, { kind: 'pid', pid: 4242 });
  });

  it('honors an explicit recordPid above everything', async () => {
    const target = await resolveRecordingTarget(
      { ...base, recordPid: 1234 },
      {
        pidListeningOnPort: async () => 4242,
        resolveCaptureHelperTarget: async () => ({ selected: { id: '1' } }),
      },
    );
    assert.deepEqual(target, { kind: 'pid', pid: 1234 });
  });

  it('returns an app-window descriptor (not a silent wrong window) when nothing resolves', async () => {
    const target = await resolveRecordingTarget(base, {
      pidListeningOnPort: async () => null,
      resolveCaptureHelperTarget: async () => ({ selected: { id: '1' } }),
    });
    assert.equal(target.kind, 'app-window');
  });
});

describe('withCapturableRecordingTarget', () => {
  it('defers window preparation until recording starts', async () => {
    let prepareCalls = 0;
    let startedTarget;
    const recorder = withCapturableRecordingTarget(
      {
        name: 'capture-helper',
        async start(request) {
          startedTarget = request.target;
          return { async stop() {} };
        },
      },
      async () => {
        prepareCalls += 1;
        return { kind: 'window-id', windowId: 'prepared' };
      },
    );

    assert.equal(prepareCalls, 0);
    await recorder.start({ target: { kind: 'pid', pid: 123 } });
    assert.equal(prepareCalls, 1);
    assert.deepEqual(startedTarget, { kind: 'window-id', windowId: 'prepared' });
  });
});

describe('pidListeningOnPort', () => {
  const timeout = () => {
    throw Object.assign(new Error('lsof ran out of its time budget.'), { code: 'CDP_TIMEOUT' });
  };

  it('returns the first listener pid within a bounded lsof wait', async () => {
    let deadline;
    const pid = await pidListeningOnPort(9324, (port, exec, options) => {
      assert.equal(port, 9324);
      deadline = options.deadline;
      return [4242, 5151];
    });
    assert.equal(pid, 4242);
    assert.ok(deadline - Date.now() <= 5000);
  });

  it('fails instead of falling back to the shared window title when lsof times out', async () => {
    await assert.rejects(pidListeningOnPort(9324, timeout), /lsof timed out.*--record-pid/u);
    await assert.rejects(
      resolveRecordingTarget(
        { cdpPort: 9324, recordPid: 0, recordAppName: 'Google Chrome' },
        { pidListeningOnPort: (port) => pidListeningOnPort(port, timeout) },
      ),
      /lsof timed out/u,
    );
  });

  it('falls back to the window target when nothing listens or lsof is missing', async () => {
    assert.equal(await pidListeningOnPort(9324, () => []), undefined);
    assert.equal(
      await pidListeningOnPort(9324, () => {
        throw new Error('lsof is required');
      }),
      undefined,
    );
  });
});

describe('resolveRunRecordingTarget', () => {
  const options = {
    cdpPort: 9324,
    recordPid: 0,
    recordWindowName: '',
    recordAppName: 'Google Chrome',
  };
  const timedOut = async () => {
    throw new Error('Could not prove which process holds CDP port 9324 (lsof timed out)');
  };

  it('resolves the recipe Chrome pid for capture-helper and fails when that lookup times out', async () => {
    assert.deepEqual(
      await resolveRunRecordingTarget('capture-helper', options, {
        pidListeningOnPort: async () => 4242,
      }),
      { kind: 'pid', pid: 4242 },
    );
    await assert.rejects(
      resolveRunRecordingTarget('capture-helper', options, { pidListeningOnPort: timedOut }),
      /lsof timed out/u,
    );
  });

  it('never runs the lsof lookup for the CDP recorder, which captures by port', async () => {
    const target = await resolveRunRecordingTarget(
      'cdp-screencast',
      { ...options, drivesPage: true },
      { pidListeningOnPort: timedOut },
    );
    assert.deepEqual(target, {
      kind: 'app-window',
      appName: 'Google Chrome',
      windowName: 'Farmslot Command Center',
    });
  });

  it('records the tab that a signed-in run opened', async () => {
    assert.deepEqual(
      await resolveRunRecordingTarget('cdp-screencast', {
        ...options,
        tabId: 'own',
        drivesPage: true,
      }),
      { kind: 'cdp-page', host: '127.0.0.1', port: 9324, targetId: 'own' },
    );
  });
});

describe('the tab recorded for a recipe whose commands drive the browser', () => {
  const uiUrl = 'http://localhost:5961';
  const tab = (id, url) => ({ id, type: 'page', url });
  const slot = tab('slot', `${uiUrl}/#fleet`);
  const proof = tab('proof', `${uiUrl}/#run/42`);

  // Asks for the recording target as a run does, against a Chrome that lists `tabs`.
  async function recordedTab(t, tabs, { named, ...options } = {}) {
    const chrome = createServer((_request, response) => response.end(JSON.stringify(tabs)));
    await new Promise((resolve) => chrome.listen(0, '127.0.0.1', resolve));
    const inherited = process.env.FARMSLOT_CDP_TARGET;
    t.after(() => {
      if (inherited === undefined) delete process.env.FARMSLOT_CDP_TARGET;
      else process.env.FARMSLOT_CDP_TARGET = inherited;
      chrome.closeAllConnections();
      chrome.close();
    });
    if (named) process.env.FARMSLOT_CDP_TARGET = named;
    else delete process.env.FARMSLOT_CDP_TARGET;
    const cdpPort = chrome.address().port;
    const target = await resolveRunRecordingTarget('cdp-screencast', {
      cdpPort,
      uiUrl,
      drivesPage: false,
      ...options,
    });
    assert.deepEqual([target.kind, target.port], ['cdp-page', cdpPort]);
    return target.targetId;
  }

  it('is the only Command Center tab, on any route', async (t) => {
    const other = tab('docs', 'https://example.com/#fleet');
    assert.equal(await recordedTab(t, [other, proof]), 'proof');
  });

  it('is the tab FARMSLOT_CDP_TARGET names among several', async (t) => {
    assert.equal(await recordedTab(t, [slot, proof], { named: 'proof' }), 'proof');
  });

  it('is refused when several match, and lists them', async (t) => {
    await assert.rejects(recordedTab(t, [slot, proof]), (error) => {
      assert.match(error.message, /2 tabs match.*FARMSLOT_CDP_TARGET/u);
      assert.match(error.message, /slot .*#fleet\n {2}proof .*#run\/42/u);
      return true;
    });
  });

  it('is refused when the named tab is gone', async (t) => {
    await assert.rejects(recordedTab(t, [slot], { named: 'proof' }), /0 tabs match/u);
  });

  for (const target of [{ recordPid: 42 }, { recordWindowName: 'Fleet' }])
    it(`is refused when the run names ${Object.keys(target)} instead`, async (t) => {
      await assert.rejects(
        recordedTab(t, [slot], target),
        /cannot record the process or window you named/u,
      );
    });
});

// A Chrome that lists `tabs`, and logs which of them each CDP call reached.
async function fakeChrome(t, tabs) {
  const calls = [];
  const results = {
    'Page.captureScreenshot': { data: Buffer.alloc(64).toString('base64') },
    'Page.getFrameTree': { frameTree: { frame: { id: 'main' } } },
    'Page.createIsolatedWorld': { executionContextId: 1 },
  };
  const server = createServer((_request, response) => {
    const origin = `ws://127.0.0.1:${server.address().port}`;
    const listed = tabs.map((tab) => ({ ...tab, webSocketDebuggerUrl: `${origin}/${tab.id}` }));
    response.end(JSON.stringify(listed));
  });
  const sockets = new WebSocketServer({ server });
  sockets.on('connection', (socket, request) => {
    socket.on('message', (message) => {
      const { id, method, params } = JSON.parse(message);
      calls.push({ tab: request.url.slice(1), method, expression: params?.expression });
      const value = { result: { type: 'number', value: Date.now() } };
      const result = method === 'Runtime.evaluate' ? value : (results[method] ?? {});
      socket.send(JSON.stringify({ id, result }));
      if (method !== 'Page.startScreencast') return;
      const frame = { data: 'AA==', sessionId: 1, metadata: { timestamp: Date.now() / 1000 } };
      socket.send(JSON.stringify({ method: 'Page.screencastFrame', params: frame }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    for (const socket of sockets.clients) socket.terminate();
    sockets.close();
    server.close();
  });
  return { port: server.address().port, calls };
}

it('a recorded run points its commands at the tab it records', async (t) => {
  const scripts = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const root = await mkdtemp(path.join(os.tmpdir(), 'farmslot-recorded-tab-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const uiUrl = 'http://localhost:5961';
  // Another instance is listed first, on the route that the command asks for.
  const { port, calls } = await fakeChrome(t, [
    { id: 'other', type: 'page', url: 'http://localhost:5174/#fleet' },
    { id: 'slot', type: 'page', url: `${uiUrl}/#fleet` },
  ]);
  const ffmpeg = path.join(root, 'ffmpeg');
  await writeFile(ffmpeg, '#!/bin/sh\nfor output; do :; done\necho video > "$output"\n', {
    mode: 0o755,
  });
  const manifest = path.join(root, 'action-manifest.json');
  const actions = JSON.parse(
    await readFile(
      path.join(scripts, '../../../docs/examples/recipes/farmslot-v1.action-manifest.json'),
      'utf8',
    ),
  );
  await writeFile(
    manifest,
    JSON.stringify(commandCenterActionManifest(actions, new Set(['command', 'end']))),
  );
  const recipe = path.join(root, 'recipe.json');
  const workflow = {
    entry: 'probe',
    nodes: {
      probe: {
        action: 'command',
        intent: 'Read the Fleet tab.',
        cmd: `"${process.execPath}" "${path.join(scripts, 'cdp.mjs')}" eval fleet "'probe'"`,
        next: 'done',
      },
      done: { action: 'end', status: 'pass' },
    },
  };
  await writeFile(
    recipe,
    JSON.stringify({
      $schema: 'https://farmslot.io/schemas/recipe-v1.schema.json',
      description: 'A command drives the browser.',
      workflow,
    }),
  );
  // Only OS basics: a managed worker shell also exports recipe trust, approval and task settings.
  const { PATH, HOME, TMPDIR } = process.env;
  const env = {
    PATH,
    HOME,
    ...(TMPDIR && { TMPDIR }),
    CAPTURE_HELPER_PATH: path.join(root, 'no-capture-helper'),
    FFMPEG_PATH: ffmpeg,
    FFPROBE_PATH: path.join(root, 'no-ffprobe'),
  };
  await promisify(execFile)(
    process.execPath,
    [
      path.join(scripts, 'agentic/run-recipe.mjs'),
      recipe,
      ...['--project-root', root, '--artifacts-dir', path.join(root, 'run')],
      ...['--action-manifest', manifest],
      ...['--ui-url', uiUrl, '--cdp-port', String(port), '--record-video'],
    ],
    { env, timeout: 20_000 },
  );
  const tabsOf = (matches) => calls.filter(matches).map(({ tab }) => tab);
  assert.deepEqual(
    tabsOf(({ method }) => method === 'Page.startScreencast'),
    ['slot'],
  );
  assert.deepEqual(
    tabsOf(({ expression }) => expression?.includes("'probe'")),
    ['slot'],
  );
});
