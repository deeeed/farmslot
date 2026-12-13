import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { describe, it } from 'node:test';

import {
  pidListeningOnPort,
  resolveRecordingTarget,
  resolveRunRecordingTarget,
} from './recording-target.mjs';
import {
  COMMAND_CENTER_RECIPE_SOURCE,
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
