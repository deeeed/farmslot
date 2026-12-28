import assert from 'node:assert/strict';
import test from 'node:test';

import {
  type ArtifactBrowserView,
  emptyArtifactBrowserView,
} from '../shared/artifact-browser-model.js';

import {
  artifactBrowserViewFromRunDetailHash,
  artifactSelectionFromRunDetailHash,
  isRunDetailHashForRun,
  liveRunDiffRedirectHash,
  runDetailArtifactBrowserHash,
  runDetailEvidenceArtifactHash,
  runDetailStepHash,
  runInventoryHashFromDetail,
  selectedStepNameFromRunDetailHash,
  standaloneRunDetailHash,
} from './run-detail-url-state.js';

test('artifact browser choices round-trip without replacing the evidence viewer link', () => {
  const view: ArtifactBrowserView = {
    query: 'close sheet report',
    types: new Set(['log', 'markdown']),
    path: 'artifacts/checks/close sheet & report.md',
    preview: true,
  };
  const initial =
    '#sessions?kind=run&project=demo&run=run-1&tab=evidence&artifactRun=run-1&artifact=other.png';
  const hash = runDetailArtifactBrowserHash('run-1', view, initial);
  assert.deepEqual(artifactBrowserViewFromRunDetailHash(hash), view);
  assert.deepEqual(
    artifactSelectionFromRunDetailHash(hash),
    artifactSelectionFromRunDetailHash(initial),
  );
  const params = new URLSearchParams(hash.split('?')[1]);
  assert.equal(params.get('project'), 'demo');
  assert.equal(params.get('tab'), 'evidence');
});

test('closing the narrow artifact preview retains its selection and clearing removes only browser state', () => {
  const view: ArtifactBrowserView = {
    query: 'report',
    types: new Set(['markdown']),
    path: 'artifacts/report.md',
    preview: false,
  };
  const initial = '#run/run-1?step=prepare&review=claim-1';
  const hash = runDetailArtifactBrowserHash('run-1', view, initial);
  assert.deepEqual(artifactBrowserViewFromRunDetailHash(hash), view);
  assert.equal(runDetailArtifactBrowserHash('run-1', emptyArtifactBrowserView(), hash), initial);
});

test('returning to inventory drops artifact browser state', () => {
  const hash = runDetailArtifactBrowserHash(
    'run-1',
    {
      query: 'report',
      types: new Set(['markdown']),
      path: 'artifacts/report.md',
      preview: true,
    },
    '#sessions?kind=run&project=demo&run=run-1&tab=evidence',
  );
  assert.equal(runInventoryHashFromDetail(hash), '#sessions?kind=run&project=demo');
});

test('run detail helpers read selected step and artifact modal state', () => {
  const hash =
    '#run/run-1?step=publication-review-1&artifactRun=run-1&artifact=captures%2Fafter.png';

  assert.equal(isRunDetailHashForRun('run-1', hash), true);
  assert.equal(isRunDetailHashForRun('run-2', hash), false);
  assert.equal(selectedStepNameFromRunDetailHash(hash), 'publication-review-1');
  assert.deepEqual(artifactSelectionFromRunDetailHash(hash), {
    artifactRun: 'run-1',
    artifact: 'captures/after.png',
    artifactView: null,
    artifactAc: null,
  });
});

test('an acceptance evidence link carries its criterion, and closing or a plain artifact drops it', () => {
  const opened = runDetailEvidenceArtifactHash(
    'run-1',
    { path: 'artifacts/evidence-ac1.png' },
    '#run/run-1',
    'AC-1',
  );
  assert.equal(
    opened,
    '#run/run-1?artifactRun=run-1&artifact=artifacts%2Fevidence-ac1.png&artifactAc=AC-1',
  );
  assert.equal(artifactSelectionFromRunDetailHash(opened).artifactAc, 'AC-1');
  assert.equal(
    runDetailEvidenceArtifactHash('run-1', { path: 'final.png' }, opened).includes('artifactAc'),
    false,
  );
  assert.equal(runDetailEvidenceArtifactHash('run-1', null, opened), '#run/run-1');
  // The criterion's gallery is in the link, so a reload opens the gallery, not the review.
  const gallery = runDetailEvidenceArtifactHash(
    'run-1',
    { path: 'artifacts/evidence-ac1.png' },
    '#run/run-1',
    'AC-1',
    true,
  );
  assert.equal(artifactSelectionFromRunDetailHash(gallery).artifactView, 'gallery');
  assert.equal(
    artifactSelectionFromRunDetailHash(
      runDetailEvidenceArtifactHash(
        'run-1',
        { path: 'artifacts/evidence-ac1.png' },
        gallery,
        'AC-1',
      ),
    ).artifactView,
    null,
  );
  assert.equal(runInventoryHashFromDetail(opened).includes('artifactAc'), false);
  assert.equal(
    runDetailStepHash(
      'run-1',
      'monitor',
      '#run/run-1?step=setup&artifactView=step&artifact=TASK.md&artifactAc=AC-1',
    ).includes('artifactAc'),
    false,
    'choosing another step drops the whole artifact set',
  );
});

test('run detail recognizes its embedded runs-inventory route', () => {
  assert.equal(
    isRunDetailHashForRun('run-1', '#sessions?kind=run&run=run-1&runsTab=history'),
    true,
  );
  assert.equal(
    isRunDetailHashForRun('run-2', '#sessions?kind=run&run=run-1&runsTab=history'),
    false,
  );
});

test('step hash updates preserve unrelated params and evidence modal params', () => {
  const hash = '#run/run-1?view=summary&artifactRun=run-1&artifact=captures%2Fafter.png';

  assert.equal(
    runDetailStepHash('run-1', 'package-refresh', hash),
    '#run/run-1?view=summary&artifactRun=run-1&artifact=captures%2Fafter.png&step=package-refresh',
  );
  assert.equal(
    runDetailStepHash('run-1', null, '#run/run-1?view=summary&step=old&artifact=keep.md'),
    '#run/run-1?view=summary&artifact=keep.md',
  );
});

test('changing artifacts removes the previous recording marker selection', () => {
  const next = runDetailEvidenceArtifactHash(
    'run-1',
    { path: 'second.mp4' },
    '#run/run-1?artifact=first.mp4&artifactTrace=7&artifactPhase=end',
  );
  assert.ok(!next.includes('artifactTrace') && !next.includes('artifactPhase'));
});

test('artifact modal hash updates preserve step and unrelated params', () => {
  const hash = '#run/run-1?view=summary&step=review+with+spaces&artifactRun=old&artifact=old.png';

  assert.equal(
    runDetailEvidenceArtifactHash('run-1', { path: 'captures/after image.png' }, hash),
    '#run/run-1?view=summary&step=review+with+spaces&artifactRun=run-1&artifact=captures%2Fafter+image.png',
  );
  assert.equal(
    runDetailEvidenceArtifactHash('run-1', null, hash),
    '#run/run-1?view=summary&step=review+with+spaces',
  );
});

test('embedded run detail updates keep the runs inventory route and filters', () => {
  const hash = '#sessions?kind=run&projects=farmslot-farm&runsTab=all&run=run-1';

  assert.equal(
    runDetailStepHash('run-1', 'ci-pass', hash),
    '#sessions?kind=run&projects=farmslot-farm&runsTab=all&run=run-1&step=ci-pass',
  );
  assert.equal(
    runDetailEvidenceArtifactHash('run-1', { path: 'captures/after.png' }, hash),
    '#sessions?kind=run&projects=farmslot-farm&runsTab=all&run=run-1&artifactRun=run-1&artifact=captures%2Fafter.png',
  );
});

test('standalone run detail drops a stale inventory selection param', () => {
  assert.equal(
    runDetailStepHash('run-1', 'monitor', '#run/run-1?run=old&projects=farmslot-farm'),
    '#run/run-1?projects=farmslot-farm&step=monitor',
  );
});

test('full-view navigation preserves filters and selected detail state', () => {
  assert.equal(
    standaloneRunDetailHash(
      'run-1',
      '#sessions?kind=run&projects=farmslot-farm&runsTab=all&run=run-1&tab=pr-preview&step=ci-pass',
    ),
    '#run/run-1?projects=farmslot-farm&runsTab=all&tab=pr-preview&step=ci-pass',
  );
});

for (const host of [
  '#plan?tab=graph&projects=demo&graph=wg_1&node=n_1&view=dag&layout=full&run=run-1',
  '#evals?view=plan&projects=demo&dataset=ds-1&state=abc&evalStep=arms&tab=patches&file=a.ts&run=run-1',
]) {
  test(`a run beside ${host.split('?')[0]} keeps that view while its steps and files open`, () => {
    assert.equal(isRunDetailHashForRun('run-1', host), true);
    assert.equal(isRunDetailHashForRun('run-2', host), false);
    const step = runDetailStepHash('run-1', 'ci-pass', host);
    assert.equal(step, `${host}&step=ci-pass`);
    assert.equal(runDetailStepHash('run-1', null, step), host);
    assert.equal(
      runDetailEvidenceArtifactHash('run-1', { path: 'after.png' }, host),
      `${host}&artifactRun=run-1&artifact=after.png`,
    );
    assert.equal(standaloneRunDetailHash('run-1', step), '#run/run-1?projects=demo&step=ci-pass');
    assert.match(
      runDetailStepHash('run-2', 'ci-pass', host),
      /^#run\/run-2\?/,
      'a run the screen does not show opens its own page',
    );
  });
}

test('back to inventory preserves its filters and removes detail-only state', () => {
  assert.equal(
    runInventoryHashFromDetail(
      '#run/run-1?projects=farmslot-farm&runsTab=history&status=done&tab=pr-preview&file=report.md&step=ci-pass',
    ),
    '#sessions?kind=run&projects=farmslot-farm&runsTab=history&status=done',
  );
});

test('the step inspector marks the artifacts it owns, and run detail links drop the mark', () => {
  const stepOwned =
    '#run/run-1?step=write-task&artifactRun=run-1&artifact=TASK.md&artifactView=step';
  assert.equal(artifactSelectionFromRunDetailHash(stepOwned).artifactView, 'step');
  // An operation-log link built from that page belongs to run detail's viewer.
  const next = runDetailEvidenceArtifactHash(
    'run-1',
    { path: 'artifacts/operations/a.log' },
    stepOwned,
  );
  assert.equal(artifactSelectionFromRunDetailHash(next).artifactView, null);
  assert.equal(artifactSelectionFromRunDetailHash(next).artifact, 'artifacts/operations/a.log');
});

test('leaving run detail drops the step inspector artifact marker too', () => {
  const next = runInventoryHashFromDetail(
    '#run/run-1?step=write-task&artifactRun=run-1&artifact=TASK.md&artifactView=step',
  );
  assert.doesNotMatch(next, /artifactView|artifact=/);
});

test('choosing another step closes the file the last step had open; history entries keep theirs', () => {
  const taskOpen =
    '#run/run-1?step=write-task&artifactRun=run-1&artifact=TASK.md&artifactView=step';
  const toMonitor = runDetailStepHash('run-1', 'monitor', taskOpen);
  assert.equal(selectedStepNameFromRunDetailHash(toMonitor), 'monitor');
  assert.equal(artifactSelectionFromRunDetailHash(toMonitor).artifact, null);
  assert.equal(artifactSelectionFromRunDetailHash(toMonitor).artifactView, null);
  // Same step (a URL reached by back/forward re-syncing): the file stays.
  assert.equal(runDetailStepHash('run-1', 'write-task', taskOpen), taskOpen);
  // A run-detail artifact is not the step's to drop.
  const runOwned = '#run/run-1?step=write-task&artifactRun=run-1&artifact=artifacts%2Fa.log';
  assert.match(runDetailStepHash('run-1', 'monitor', runOwned), /artifact=artifacts%2Fa\.log/);
});

test('returning from standalone detail drops its run-owned progress expansion state', () => {
  const hash =
    '#run/current?subtasks=!current%3Aworker&stepDetails=current%3A6&projects=cc&panels=sidebar';
  assert.equal(runInventoryHashFromDetail(hash), '#sessions?kind=run&projects=cc&panels=sidebar');
});

test('content search and its exact match preview round-trip, then leave with the run', () => {
  const view: ArtifactBrowserView = {
    query: '',
    types: new Set(),
    path: 'artifacts/worker.log',
    preview: true,
    contentQuery: 'capability failed',
    line: 42,
    bundleDigest: 'bundle',
    contentSha256: 'a'.repeat(64),
  };
  const hash = runDetailArtifactBrowserHash(
    'run-1',
    view,
    '#sessions?kind=run&run=run-1&projects=cc',
  );
  assert.deepEqual(artifactBrowserViewFromRunDetailHash(hash), view);
  const reset = runInventoryHashFromDetail(hash);
  assert.equal(reset, '#sessions?kind=run&projects=cc');
});

test('run detail ?tab=diff opens the diff artifact view outside publication gates and releases cleanly when cleared', () => {
  const hash = '#run/run-1?tab=diff';
  // When a publication gate is mounted, artifact browser stays empty so <ready-workspace> owns ?tab=diff.
  assert.deepEqual(artifactBrowserViewFromRunDetailHash(hash), emptyArtifactBrowserView());

  // Outside publication gates, ?tab=diff filters the artifact explorer to diff artifacts and previews the first diff.
  assert.deepEqual(
    artifactBrowserViewFromRunDetailHash(hash, {
      defaultDiffView: true,
      defaultDiffPath: 'artifacts/diff.txt',
    }),
    {
      query: '',
      types: new Set(['diff']),
      path: 'artifacts/diff.txt',
      preview: true,
    },
  );

  // Clearing the artifact browser view removes ?tab=diff so the panel can collapse cleanly.
  assert.equal(
    runDetailArtifactBrowserHash('run-1', emptyArtifactBrowserView(), hash),
    '#run/run-1',
  );

  // An active run with a bound slot and no mirrored diff artifact redirects to the run-bound slot diff view.
  assert.equal(
    liveRunDiffRedirectHash({ id: 'run-1', status: 'monitoring', slotId: 'slot-1' }, hash, false),
    '#slot/slot-1?runId=run-1&tab=diff',
  );
  // Once a mirrored diff artifact exists, or for terminal runs, stay in run detail without slot fallback.
  assert.equal(
    liveRunDiffRedirectHash({ id: 'run-1', status: 'monitoring', slotId: 'slot-1' }, hash, true),
    null,
  );
  assert.equal(
    liveRunDiffRedirectHash({ id: 'run-1', status: 'done', slotId: 'slot-1' }, hash, false),
    null,
  );
  // Pinned diff links (snapshotDecision / snapshotBundle / legacy reviewDecision / artifactBundle)
  // must never fall back to a live slot diff, and snapshot params survive viewer state updates.
  const pinnedSnapshotHash = `#run/run-1?tab=diff&snapshotDecision=dec-1&snapshotBundle=${'a'.repeat(64)}`;
  assert.equal(
    liveRunDiffRedirectHash(
      { id: 'run-1', status: 'monitoring', slotId: 'slot-1' },
      pinnedSnapshotHash,
      false,
    ),
    null,
  );
  assert.equal(
    liveRunDiffRedirectHash(
      { id: 'run-1', status: 'monitoring', slotId: 'slot-1' },
      `#run/run-1?tab=diff&snapshotBundle=${'a'.repeat(64)}`,
      false,
    ),
    null,
  );
  // Toggling Search contents or clearing the artifact browser must never drop snapshotDecision/snapshotBundle.
  const afterBrowserClear = runDetailArtifactBrowserHash(
    'run-1',
    emptyArtifactBrowserView(),
    pinnedSnapshotHash,
  );
  assert.match(afterBrowserClear, /snapshotDecision=dec-1/);
  assert.match(afterBrowserClear, new RegExp(`snapshotBundle=${'a'.repeat(64)}`));
});

test('navigateHash replace-route updates location via replaceState and notifies hashchange listeners', async (t) => {
  const { navigateHash } = await import('../../utils/url-state.js');
  const previousLocation = Object.getOwnPropertyDescriptor(globalThis, 'location');
  const previousHistory = Object.getOwnPropertyDescriptor(globalThis, 'history');
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const loc = { hash: '#run/run-1?tab=diff' };
  const replaced: string[] = [];
  const events: string[] = [];
  Object.defineProperty(globalThis, 'location', { configurable: true, value: loc });
  Object.defineProperty(globalThis, 'history', {
    configurable: true,
    value: {
      replaceState: (_state: unknown, _title: string, next: string) => {
        replaced.push(next);
        loc.hash = next;
      },
      pushState: () => {},
    },
  });
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: {
      dispatchEvent: (event: Event) => {
        events.push(event.type);
        return true;
      },
    },
  });
  t.after(() => {
    for (const [key, descriptor] of [
      ['location', previousLocation],
      ['history', previousHistory],
      ['window', previousWindow],
    ] as const) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  });

  navigateHash('#slot/slot-1?runId=run-1&tab=diff', 'replace-route');
  assert.deepEqual(replaced, ['#slot/slot-1?runId=run-1&tab=diff']);
  assert.deepEqual(events, ['hashchange']);
});

test('leaving a run or switching run rows clears snapshotDecision and snapshotBundle', async () => {
  const { runsHashWithState } = await import('../../state-url-state.js');
  const digest = 'a'.repeat(64);
  const pinnedRunHash = `#sessions?kind=run&status=done&run=run-1&tab=diff&snapshotDecision=dec-1&snapshotBundle=${digest}`;

  const backToRuns = runInventoryHashFromDetail(pinnedRunHash);
  assert.equal(backToRuns, '#sessions?kind=run&status=done');

  const switchedRun = runsHashWithState({ status: 'done', run: 'run-2' }, pinnedRunHash);
  assert.equal(switchedRun, '#sessions?kind=run&status=done&run=run-2');
});
