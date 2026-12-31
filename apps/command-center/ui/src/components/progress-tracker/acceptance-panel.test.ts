import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import { createEvidenceReviewModel, runEvidenceView } from '@farmslot/adapter-sdk/evidence';
import {
  type AcceptanceCriterionStatus,
  type AcceptanceStatusLedger,
  digestRecipeDocument,
  type RecordedEvidencePackageInput,
} from '@farmslot/protocol';
import { acceptancePanelPresentation } from '@farmslot/review-dispatch';

import { litBindings, litText } from '../../testing/lit-text.js';
import { acceptanceEvidenceSelection } from '../runs/run-detail-model.js';
import { evidenceLabel } from '../shared/screenshot-caption.js';

import {
  type AcceptanceEvidenceOpen,
  acceptancePanelInputs,
  renderAcceptancePanel,
  type RunAcceptanceData,
  runAcceptanceEvidenceRows,
} from './acceptance-panel.js';

function criterion(overrides: Partial<AcceptanceCriterionStatus> = {}): AcceptanceCriterionStatus {
  return {
    id: 'AC-1',
    text: 'The panel lists every criterion',
    verdict: 'proven',
    evidence: [],
    recipeNodes: [],
    updatedAt: '2026-09-19T10:00:00.000Z',
    ...overrides,
  };
}

function ledger(criteria: AcceptanceCriterionStatus[]): AcceptanceStatusLedger {
  return { schemaVersion: 1, criteria };
}

test('criterion text is readable without opening a second disclosure', () => {
  const text = litText(renderAcceptancePanel(ledger([criterion()]), { embedded: true }));
  assert.match(text, /The panel lists every criterion/);
  assert.doesNotMatch(text, /<details class="gate-claim-text"|<summary class="ac-text"/);
  assert.match(text, /data-testid="acceptance-row"/);
});

test('a missing ledger has a diagnostic, never a zero acceptance tally', () => {
  const text = litText(renderAcceptancePanel(ledger([]), { error: 'Malformed task ledger' }));
  assert.match(text, /Malformed task ledger/);
  assert.doesNotMatch(text, /0\/0|acceptance-counts/);
});

test('criterion text can quote a zero tally without becoming the assessment count', () => {
  const text = litText(
    renderAcceptancePanel(
      ledger([criterion({ text: 'Never show 0/0 assessed', verdict: 'missing' })]),
    ),
  );
  assert.match(text, /Never show 0\/0 assessed/);
  assert.match(text, /data-testid="acceptance-counts"[^>]*>1\/1 assessed/);
});

test('a package without criteria shows evidence diagnostics without a zero assessment count', () => {
  const model = createEvidenceReviewModel({
    context: 'run-detail',
    contractVersion: 1,
    readErrors: ['The recorded summary is missing.'],
  });
  const text = litText(renderAcceptancePanel(ledger([]), { evidenceModel: model }));
  assert.match(text, />Evidence<\/span>/);
  assert.doesNotMatch(text, /acceptance-counts|0\/0 assessed/);
  assert.match(text, /Invalid/);
  assert.match(text, /The recorded summary is missing/);
});

test('supporting files start collapsed and remain available under their original AC', () => {
  const paths = ['artifacts/proof.png', 'artifacts/still.png', 'artifacts/trace.json'];
  const text = litText(
    renderAcceptancePanel(ledger([criterion({ evidence: paths })]), {
      evidenceHref: (path) => `/artifact/${path}`,
    }),
  );
  const raw = text.match(/<details[^>]*data-testid="acceptance-raw-artifacts"[^>]*>/)?.[0];
  assert.ok(raw);
  assert.doesNotMatch(raw, /\bopen\b/);
  assert.match(text, /raw artifacts \(3\)/);
  assert.ok(text.indexOf('/artifact/artifacts/proof.png') > text.indexOf(raw));
  for (const path of paths) assert.ok(text.includes(`/artifact/${path}`));
  assert.match(text, /data-ac-id=AC-1/);
  assert.match(text, /data-ac-verdict=proven/);
});

test('each row carries its id, verdict, proof mode, evidence and note', () => {
  const text = litText(
    renderAcceptancePanel(
      ledger([
        criterion({
          id: 'AC-1',
          text: 'Run detail shows verdicts',
          verdict: 'proven',
          proofMode: 'visual',
          evidence: ['artifacts/after-panel.png'],
          recipeNodes: ['assert-panel'],
        }),
        criterion({
          id: 'AC-2',
          text: 'Weak blocks the mark',
          verdict: 'weak',
          note: 'Unit test only.',
        }),
      ]),
      { evidenceHref: (evidencePath) => `/api/run-artifact?path=${evidencePath}` },
    ),
  );
  assert.match(text, /AC-1/);
  assert.match(text, /Run detail shows verdicts/);
  assert.match(text, /visual/);
  assert.match(text, /assert-panel/);
  // Evidence renders as a link on its basename, with the full path available.
  assert.match(text, /\/api\/run-artifact\?path=artifacts\/after-panel\.png/);
  assert.match(text, /after-panel\.png/);
  assert.match(text, /ac-row ac-weak/);
  assert.match(text, /Unit test only\./);
  // The verdict is the worker's claim, printed as recorded.
  assert.match(text, /data-ac-verdict=/);
});

test('a ledger with no criteria renders nothing at all', () => {
  assert.equal(litText(renderAcceptancePanel(ledger([]))), '');
});

test('a registered criterion with no verdict still gets a row, and counts against the total', () => {
  const registered = [
    { id: 'AC-1', text: 'Proven already' },
    { id: 'AC-2', text: 'Not judged yet' },
    { id: 'AC-3', text: 'Also not judged' },
  ];
  const view = acceptancePanelPresentation(
    ledger([criterion({ id: 'AC-1', text: 'Proven already' })]),
    registered,
  );
  // The ledger holds one entry; the run has three criteria.
  assert.equal(view.counts, '1/3 assessed · 1 proven');
  assert.match(view.countsTooltip, /not assessed 2$/);
  assert.equal(view.defaultOpen, true);

  const text = litText(
    renderAcceptancePanel(ledger([criterion({ id: 'AC-1', text: 'Proven already' })]), {
      criteria: registered,
    }),
  );
  assert.match(text, /AC-2/);
  assert.match(text, /Not judged yet/);
  assert.match(text, /not assessed/);
  assert.match(text, /ac-row ac-none/);
  // Nothing invents a verdict for an unjudged criterion.
  assert.doesNotMatch(text, /ac-row ac-missing/);
});

test('with only criteria and no ledger the panel still lists them as unjudged', () => {
  const text = litText(
    renderAcceptancePanel(ledger([]), {
      criteria: [
        { id: 'AC-1', text: 'First' },
        { id: 'AC-2', text: 'Second' },
      ],
    }),
  );
  assert.match(text, /0\/2 assessed/);
  assert.match(text, /First/);
  assert.match(text, /Second/);
});

test('an unreadable ledger says so instead of rendering nothing', () => {
  const text = litText(
    renderAcceptancePanel(ledger([]), {
      criteria: [{ id: 'AC-1', text: 'First' }],
      error: 'invalid artifacts/acceptance-status.json: Unexpected token',
    }),
  );
  assert.match(text, /ledger unreadable: invalid artifacts\/acceptance-status\.json/);
  assert.match(text, /acceptance-error/);
  // The criteria still list, so the operator sees what was supposed to be judged.
  assert.match(text, /AC-1/);

  // An error with nothing else known still renders the panel.
  const bare = litText(renderAcceptancePanel(ledger([]), { error: 'cannot read handoff.json' }));
  assert.match(bare, /ledger unreadable: cannot read handoff\.json/);
});

test('evidence shows its basename so a long path cannot break the row', () => {
  assert.equal(
    evidenceLabel('artifacts/recipe-run/screens/after-order-sheet.png'),
    'after-order-sheet.png',
  );
  assert.equal(evidenceLabel('after.png'), 'after.png');
  assert.equal(evidenceLabel('screens/005-pass-see-the-total.png'), 'See the total');
});

test('manifest-linked criteria render as evidence linked, labelled, and never as proven', () => {
  const registered = [
    { id: 'AC-1', text: 'First' },
    { id: 'AC-2', text: 'Second' },
    { id: 'AC-3', text: 'Third' },
    { id: 'AC-4', text: 'Fourth' },
  ];
  const evidenceLinks = [
    { id: 'AC-1', evidence: ['artifacts/run/after-sheet.png'] },
    { id: 'AC-3', evidence: ['artifacts/trace.json'] },
  ];
  const text = litText(
    renderAcceptancePanel(ledger([]), {
      criteria: registered,
      evidenceLinks,
      evidenceHref: (evidencePath) => `/api/run-artifact?path=${evidencePath}`,
    }),
  );
  // Nothing is assessed: linked evidence is not a verdict.
  assert.match(text, /0\/4 assessed · 2 evidence linked/);
  assert.match(text, /from evidence manifest, not verdicts/);
  assert.match(text, /data-ac-id=AC-1\s+data-ac-verdict=evidence-linked/);
  assert.match(text, /ac-row ac-evidence-linked/);
  assert.match(text, /evidence linked/);
  assert.match(text, /\/api\/run-artifact\?path=artifacts\/run\/after-sheet\.png/);
  assert.match(text, /after-sheet\.png/);
  assert.equal(text.match(/ac-row ac-evidence-linked/g)?.length, 2);
  assert.equal(text.match(/ac-row ac-none/g)?.length, 2, 'AC-2 and AC-4 stay not assessed');
  assert.doesNotMatch(text, /ac-row ac-proven/);

  // A ledger always wins: links are ignored once any verdict is recorded.
  const withLedger = litText(
    renderAcceptancePanel(ledger([criterion({ id: 'AC-2', text: 'Second', verdict: 'weak' })]), {
      criteria: registered,
      evidenceLinks,
    }),
  );
  assert.doesNotMatch(withLedger, /evidence linked/);
  assert.doesNotMatch(withLedger, /acceptance-source/);
  assert.match(withLedger, /1\/4 assessed/);
});

function click(overrides: Partial<MouseEvent> = {}) {
  let prevented = false;
  const event = {
    button: 0,
    metaKey: false,
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
    preventDefault: () => {
      prevented = true;
    },
    ...overrides,
  } as MouseEvent;
  return { event, prevented: () => prevented };
}

test('a criterion with nothing to open shows neither More nor Review evidence', () => {
  const text = litText(
    renderAcceptancePanel(ledger([]), {
      criteria: [
        { id: 'AC-1', text: 'Not started' },
        { id: 'AC-2', text: 'Linked' },
      ],
      evidenceLinks: [{ id: 'AC-2', evidence: ['artifacts/proof.png'] }],
      openEvidence: () => undefined,
    }),
  );
  const [first, second] = text.split('<li').slice(1);
  assert.match(first, /data-ac-id=AC-1/);
  assert.doesNotMatch(first, /Review\s+evidence|>More</);
  assert.match(second, /data-ac-id=AC-2/);
  assert.match(second, /Review\s+evidence/);
  assert.match(second, />More</);
});

test('clicking an evidence file opens the files of its criterion, in order, in the host viewer', () => {
  const windowOpen = Object.getOwnPropertyDescriptor(globalThis, 'open');
  const opened: string[] = [];
  Object.defineProperty(globalThis, 'open', {
    configurable: true,
    value: (url: string) => opened.push(url),
  });
  try {
    const calls: AcceptanceEvidenceOpen[] = [];
    const panel = renderAcceptancePanel(ledger([]), {
      criteria: [
        { id: 'AC-1', text: 'First' },
        { id: 'AC-2', text: 'Second' },
      ],
      evidenceLinks: [
        { id: 'AC-1', evidence: ['artifacts/evidence-ac1-a.png', 'artifacts/evidence-ac1-b.png'] },
        { id: 'AC-2', evidence: ['artifacts/teardown-final-state.png'] },
      ],
      evidenceHref: (evidencePath) => `/api/run-artifact?path=${evidencePath}`,
      openEvidence: (open) => calls.push(open),
    });
    const handlers = litBindings(panel, '@click=') as Array<(event: MouseEvent) => void>;
    assert.equal(
      handlers.length,
      8,
      'two row review actions, three inline screenshot thumbnails, and three file links',
    );

    const second = click();
    handlers[4](second.event);
    assert.equal(second.prevented(), true, 'the browser does not follow the link');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].criterion.id, 'AC-1');
    assert.equal(calls[0].criterion.text, 'First');
    assert.deepEqual(calls[0].evidence, [
      'artifacts/evidence-ac1-a.png',
      'artifacts/evidence-ac1-b.png',
    ]);
    assert.equal(calls[0].index, 1);

    handlers[7](click().event);
    assert.equal(calls[1].criterion.id, 'AC-2');
    assert.deepEqual(calls[1].evidence, ['artifacts/teardown-final-state.png']);
    assert.equal(calls[1].index, 0);

    // Clicking the inline screenshot thumbnail opens that exact screenshot in the host viewer.
    handlers[2](click().event);
    assert.equal(calls.length, 3);
    assert.equal(calls[2].criterion.id, 'AC-1');
    assert.equal(calls[2].index, 1);

    const modified = click({ metaKey: true });
    handlers[3](modified.event);
    assert.equal(modified.prevented(), false, 'cmd-click keeps the new-tab behaviour');
    assert.equal(calls.length, 3);
    assert.deepEqual(opened, [], 'nothing calls window.open');
  } finally {
    if (windowOpen) Object.defineProperty(globalThis, 'open', windowOpen);
    else delete (globalThis as { open?: unknown }).open;
  }
});

test('the rows run detail resolves links from are exactly the rows the run page panel renders', () => {
  const shapes: Record<string, RunAcceptanceData> = {
    ledger: {
      acceptanceStatus: ledger([
        criterion({ id: 'AC-1', evidence: ['artifacts/a.png', 'artifacts/b.png'] }),
        criterion({ id: 'AC-2', text: 'Second', verdict: 'weak', evidence: ['artifacts/c.log'] }),
      ]),
      acceptanceCriteria: [
        { id: 'AC-1', text: 'The panel lists every criterion' },
        { id: 'AC-2', text: 'Second' },
        { id: 'AC-3', text: 'Third' },
      ],
      // Links are ignored once a ledger exists.
      acceptanceEvidenceLinks: [{ id: 'AC-3', evidence: ['artifacts/ignored.png'] }],
    },
    manifestLinks: {
      acceptanceStatus: null,
      acceptanceCriteria: [
        { id: 'AC-1', text: 'First' },
        { id: 'AC-2', text: 'Second' },
      ],
      acceptanceEvidenceLinks: [{ id: 'AC-2', evidence: ['artifacts/x.png', 'artifacts/y.png'] }],
    },
    criteriaOnly: { acceptanceCriteria: [{ id: 'AC-1', text: 'First' }] },
    errorOnly: { acceptanceStatusError: 'bad json' },
    nothing: {},
  };
  for (const [name, data] of Object.entries(shapes)) {
    const inputs = acceptancePanelInputs(data);
    const rows = runAcceptanceEvidenceRows(data);
    if (!inputs) {
      assert.deepEqual(rows, [], `${name}: a hidden panel has no rows`);
      continue;
    }
    const { ledger: panelLedger, ...options } = inputs;
    const panel = renderAcceptancePanel(panelLedger, {
      ...options,
      evidenceHref: (evidencePath) => evidencePath,
    });
    assert.deepEqual(
      litBindings(panel, 'data-ac-id='),
      rows.map((row) => row.view.id),
      `${name}: same rows in the same order`,
    );
    assert.deepEqual(
      litBindings(panel, 'href='),
      rows.flatMap((row) => row.evidence),
      `${name}: same evidence files in the same order`,
    );
  }
});

test('an unreadable evidence manifest is shown muted, apart from a ledger error', () => {
  const text = litText(
    renderAcceptancePanel(ledger([]), {
      criteria: [{ id: 'AC-1', text: 'First' }],
      evidenceLinksError: 'artifacts/evidence-manifest.json: Unexpected token',
    }),
  );
  assert.match(text, /evidence manifest unreadable: artifacts\/evidence-manifest\.json/);
  assert.match(text, /acceptance-evidence-error/);
  assert.doesNotMatch(text, /acceptance-error"/, 'not the loud ledger error');
  assert.match(text, /not assessed/);
  // Run detail hands it through the same inputs the panel renders from.
  assert.equal(
    acceptancePanelInputs({
      acceptanceCriteria: [{ id: 'AC-1', text: 'First' }],
      acceptanceEvidenceLinksError: 'artifacts/evidence-manifest.json: Unexpected token',
    })?.evidenceLinksError,
    'artifacts/evidence-manifest.json: Unexpected token',
  );
});

test('legacy package diagnostics render once in neutral collapsed details even without criteria', () => {
  const model = createEvidenceReviewModel({
    package: {
      summary: undefined,
      trace: undefined,
      manifest: undefined,
      artifactPaths: [],
      artifactDigests: {},
      timelines: {},
    },
    packagePath: 'artifacts/old-run',
    readErrors: ['Missing required Recipe v1 artifact summary.json.'],
  });
  const text = litText(renderAcceptancePanel(ledger([]), { evidenceModel: model }));
  assert.match(text, /evidence-package-status/);
  assert.match(text, /Legacy/);
  assert.match(text, /old-run/);
  assert.match(text, /Show details/);
  assert.equal((text.match(/Missing summary.json/g) ?? []).length, 1);
  assert(!text.includes('class="ac-error"'));
  assert(!text.includes('<details open'));
});

test('the gate can show every registered criterion before evidence has loaded', () => {
  const text = litText(
    renderAcceptancePanel(
      { schemaVersion: 1, criteria: [] },
      {
        expanded: true,
        criteria: [
          { id: 'AC-2', text: 'The address is defined in a single config location.' },
          { id: 'AC-4', text: 'Tests cover the fee wallet being applied to orders.' },
        ],
      },
    ),
  );
  assert.match(text, /The address is defined in a single config location/);
  assert.match(text, /Tests cover the fee wallet being applied to orders/);
  assert.equal(
    litBindings(
      renderAcceptancePanel(
        { schemaVersion: 1, criteria: [] },
        { expanded: true, criteria: [{ id: 'AC-2', text: 'A registered criterion' }] },
      ),
      '?open=',
    )[0],
    true,
  );
});

test('each AC row names the recording its verdict comes from', () => {
  const text = litText(
    renderAcceptancePanel(
      ledger([
        criterion({ evidence: ['artifacts/recipe-runs/20261101072653297-84101/trace.json'] }),
      ]),
    ),
  );
  // The run directory stamp is UTC; the row shows the viewer's local time.
  const time = new Date('2026-11-01T07:26:00Z');
  const pad = (value: number) => String(value).padStart(2, '0');
  assert.ok(text.includes(`Recording ${pad(time.getHours())}:${pad(time.getMinutes())}`));
});

test('proof steps render the shared run evidence view, the same groups the local viewer reads', () => {
  const { input } = JSON.parse(
    readFileSync(
      new URL(
        '../../../../../../packages/recipe-runner/test/fixtures/visual-review-package.json',
        import.meta.url,
      ),
      'utf8',
    ),
  ) as { input: RecordedEvidencePackageInput };
  const model = createEvidenceReviewModel({ context: 'run-detail', package: input });
  const text = litText(
    renderAcceptancePanel(ledger([]), { evidenceModel: model, showOccurrences: true }),
  );
  const groups = runEvidenceView(model).stepGroups;
  assert.deepEqual(
    groups.map(({ label, steps }) => [label, steps.map((step) => step.traceIndex)]),
    [
      ['check-1', [1]],
      ['Other steps', [0, 2]],
    ],
  );
  for (const { label } of groups) assert.match(text, new RegExp(`>${label}</span>`, 'u'));
  assert.match(text, /Verify value 1\./u);
});

test('proven AC rows surface direct video clip playback and inline screenshot thumbnails', () => {
  const { input } = JSON.parse(
    readFileSync(
      new URL(
        '../../../../../../packages/recipe-runner/test/fixtures/visual-review-package.json',
        import.meta.url,
      ),
      'utf8',
    ),
  ) as { input: RecordedEvidencePackageInput };
  const model = createEvidenceReviewModel({
    context: 'run-detail',
    package: input,
    artifactPrefix: 'artifacts/recipe-runs/run-1/',
  });
  const opened: AcceptanceEvidenceOpen[] = [];
  const panel = renderAcceptancePanel(ledger([]), {
    evidenceModel: model,
    evidenceHref: (path) => `/api/run-artifact?path=${encodeURIComponent(path)}`,
    openEvidence: (open) => opened.push(open),
  });
  const text = litText(panel);
  const rows = text.split('<li\n        class="ac-row');
  const checkRow = rows.find((chunk) => chunk.includes('data-ac-id=check-1')) ?? '';
  const moreIndex = checkRow.indexOf('<details class="ac-more-actions">');
  const watchIndex = checkRow.indexOf('Watch proof · 0:00');
  const thumbIndex = checkRow.indexOf('data-testid="acceptance-proof-thumb"');
  assert.ok(watchIndex > -1 && watchIndex < moreIndex, 'Watch proof sits directly on the AC row');
  assert.ok(
    thumbIndex > -1 && thumbIndex < moreIndex,
    'screenshot proof thumbnail sits directly on the AC row',
  );
  assert.match(checkRow, /data-artifact-path=artifacts\/recipe-runs\/run-1\/stills\/1\.png/);

  // Clicking the row's Watch proof button selects the claim's clip, forwards its trace seek target, and opens the video.
  const handlers = litBindings(panel, '@click=') as Array<() => void>;
  handlers[0]();
  assert.equal(opened.length, 1);
  assert.equal(opened[0].criterion.id, 'case-1');
  assert.equal(opened[0].evidence[opened[0].index], 'artifacts/recipe-runs/run-1/video.mp4');
  assert.equal(opened[0].initialTraceIndex, 1);
  assert.equal(opened[0].initialTracePhase, 'start');
  assert.equal(model.selection?.claimId, 'case-1');
  assert.equal(model.selection?.clips[0]?.videoPath, 'video.mp4');

  // acceptanceEvidenceSelection threads initialTraceIndex onto the opened lightbox item.
  const selection = acceptanceEvidenceSelection({
    runId: 'run-1',
    familyId: 'fam-1',
    criterion: opened[0].criterion,
    evidence: opened[0].evidence,
    index: opened[0].index,
    initialTraceIndex: opened[0].initialTraceIndex,
    initialTracePhase: opened[0].initialTracePhase,
    evidenceModel: model,
    runArtifacts: [],
    artifactUrl: (artifact) => `/api/run-artifact?path=${artifact.path}`,
  });
  assert.equal(selection.items[selection.index]?.initialTraceIndex, 1);
  assert.equal(selection.items[selection.index]?.initialTracePhase, 'start');

  // Clicking the inline screenshot thumbnail opens that exact screenshot without a video trace seek.
  handlers[1]();
  assert.equal(opened.length, 2);
  assert.equal(opened[1].criterion.id, 'case-1');
  assert.equal(opened[1].evidence[opened[1].index], 'artifacts/recipe-runs/run-1/stills/1.png');
  assert.equal(opened[1].initialTraceIndex, undefined);
});

test('state-only assertions render inline proof-step details instead of a dead-end openOccurrence button, while openable occurrences invoke openOccurrence', () => {
  const recipe = {
    $schema: 'https://farmslot.io/schemas/recipe-v1.schema.json',
    description: 'State-only assertion proof.',
    proofTargets: [
      { id: 'AC-1', claim: 'State count is 1.', kind: 'acceptance', proofMode: 'state' },
    ],
    workflow: {
      entry: 'read-1',
      nodes: {
        'read-1': { action: 'state_read', intent: 'Read value 1.', next: 'assert-1' },
        'assert-1': {
          action: 'assert_output',
          source: 'read-1',
          intent: 'Verify count equals 1.',
          assert: { path: '$.count', operator: 'eq', value: 1 },
          proves: ['AC-1'],
          next: 'done',
        },
        done: { action: 'end', status: 'pass' },
      },
    },
  };
  const invocation = {
    version: 1,
    recipeRunId: 'state-only-attempt',
    recipeDigest: digestRecipeDocument(recipe),
    startedAt: '2026-01-01T00:00:00.000Z',
    params: {},
    redactedPaths: [],
  };
  const stateOnly: RecordedEvidencePackageInput = {
    recipe,
    trace: {
      metadata: { recipeRunId: 'state-only-attempt' },
      entries: [
        {
          nodeId: 'read-1',
          action: 'state_read',
          intent: 'Read value 1.',
          ok: true,
          startedAt: '2026-01-01T00:00:00.200Z',
          endedAt: '2026-01-01T00:00:00.300Z',
          durationMs: 100,
          next: 'assert-1',
          output: { count: 1 },
        },
        {
          nodeId: 'assert-1',
          action: 'assert_output',
          intent: 'Verify count equals 1.',
          ok: true,
          startedAt: '2026-01-01T00:00:00.400Z',
          endedAt: '2026-01-01T00:00:00.700Z',
          durationMs: 300,
          next: 'done',
          proves: ['AC-1'],
          output: {
            source: 'read-1',
            assertion: { path: '$.count', operator: 'eq', value: 1 },
          },
        },
        {
          nodeId: 'done',
          action: 'end',
          ok: true,
          startedAt: '2026-01-01T00:00:01.000Z',
          endedAt: '2026-01-01T00:00:01.000Z',
          durationMs: 0,
          status: 'pass',
        },
      ],
    },
    invocation,
    recipeRunId: 'state-only-attempt',
    claims: {
      schemaVersion: 2,
      recipeRunId: 'state-only-attempt',
      criteria: [
        {
          id: 'AC-1',
          text: 'State count is 1.',
          kind: 'acceptance',
          proofMode: 'state',
          verdict: 'proven',
          recipeNodes: ['assert-1'],
          assertionIndices: [1],
          evidence: [],
          timing: 'outside-recording',
          moments: [],
        },
      ],
      recording: { status: 'explicit-off', segments: [] },
    },
    summary: {
      recipeRunId: 'state-only-attempt',
      status: 'pass',
      total: 3,
      passed: 3,
      failed: 0,
      cause_counts: { subject: 0, harness: 0, environment: 0, unknown: 0 },
      invocationDigest: digestRecipeDocument(invocation),
    },
    recipeResolution: {
      schema_version: 1,
      root: { ref: '$root', digest: digestRecipeDocument(recipe) },
      dependencies: [],
      edges: [],
    },
    resolvedRecipes: {},
    manifest: {
      version: 1,
      runStatus: 'pass',
      artifacts: [
        { path: 'recipe.json', type: 'recipe' },
        { path: 'trace.json', type: 'trace' },
        { path: 'summary.json', type: 'summary' },
        { path: 'acceptance-status.json', type: 'json' },
      ],
    },
    artifactPaths: [
      'recipe.json',
      'trace.json',
      'summary.json',
      'acceptance-status.json',
      'artifact-manifest.json',
      'recipe-resolution.json',
      'recipe-invocation.json',
    ],
    artifactDigests: {},
    timelines: {},
  };
  const pureStateModel = createEvidenceReviewModel({ context: 'run-detail', package: stateOnly });
  assert.deepEqual(pureStateModel.errors, []);
  assert.equal(pureStateModel.claimFocusPath('AC-1'), undefined);
  assert.ok(pureStateModel.claims[0]!.occurrences.length > 0);

  // Pure state assertion has no artifact/cue: never offers a dead-end openOccurrence button,
  // and instead exposes proof-step-details directly on the AC row before More.
  const openedTraces: number[] = [];
  const pureStateText = litText(
    renderAcceptancePanel(ledger([]), {
      evidenceModel: pureStateModel,
      openOccurrence: (traceIndex) => openedTraces.push(traceIndex),
    }),
  );
  assert.doesNotMatch(pureStateText, /criterion-evidence-AC-1/);
  const checkIndex = pureStateText.indexOf('data-testid="acceptance-proof-check"');
  const moreIndex = pureStateText.indexOf('<details class="ac-more-actions">');
  assert.ok(checkIndex > -1 && checkIndex < moreIndex, 'inline proof check sits before More');
  assert.match(pureStateText, /Verify count equals 1\./);
  assert.match(pureStateText, /label=View proof step/);

  // When the occurrence owns a retained step artifact, openOccurrence IS offered and invoked.
  const withStepArtifact: RecordedEvidencePackageInput = structuredClone(stateOnly);
  const manifestObj = withStepArtifact.manifest as { artifacts: Array<Record<string, unknown>> };
  manifestObj.artifacts.push({
    path: 'checks/count.json',
    type: 'json',
    metadata: { recordedEvidence: { traceIndex: 1 } },
  });
  withStepArtifact.artifactPaths = [...(withStepArtifact.artifactPaths ?? []), 'checks/count.json'];
  const artifactOccurrenceModel = createEvidenceReviewModel({
    context: 'run-detail',
    package: withStepArtifact,
  });
  assert.deepEqual(artifactOccurrenceModel.errors, []);
  assert.equal(artifactOccurrenceModel.claimFocusPath('AC-1'), undefined);
  assert.equal(artifactOccurrenceModel.claims[0]!.occurrences[0]!.artifacts.length, 1);

  const withoutOpen = litText(
    renderAcceptancePanel(ledger([]), { evidenceModel: artifactOccurrenceModel }),
  );
  assert.doesNotMatch(withoutOpen, /criterion-evidence-AC-1/);

  const withOpen = renderAcceptancePanel(ledger([]), {
    evidenceModel: artifactOccurrenceModel,
    openOccurrence: (traceIndex) => openedTraces.push(traceIndex),
  });
  const text = litText(withOpen);
  assert.match(text, /data-testid=criterion-evidence-AC-1/);
  assert.match(text, /View proof step/);
  const handlers = litBindings(withOpen, '@click=') as Array<() => void>;
  handlers[0]();
  assert.deepEqual(openedTraces, [1]);
});

test('inline screenshot thumbnail URL resolution is bounded to the visible cap', () => {
  const hrefCalls: string[] = [];
  const shots = ['artifacts/s1.png', 'artifacts/s2.png', 'artifacts/s3.png', 'artifacts/s4.png'];
  const text = litText(
    renderAcceptancePanel(ledger([criterion({ evidence: shots })]), {
      evidenceHref: (path) => {
        hrefCalls.push(path);
        return `/api/run-artifact?path=${path}`;
      },
      openEvidence: () => undefined,
    }),
  );
  assert.match(text, /\+2 more/);
  // 2 inline thumbnail calls (bounded at MAX_INLINE_PROOF_THUMBNAILS) + 4 file links in More.
  assert.deepEqual(hrefCalls, [...shots.slice(0, 2), ...shots]);
});

test('hash-only evidenceHref links do not render broken inline image thumbnails', () => {
  const text = litText(
    renderAcceptancePanel(ledger([criterion({ evidence: ['artifacts/proof.png'] })]), {
      evidenceHref: (path) => `#run/run-1?artifact=${encodeURIComponent(path)}`,
      openEvidence: () => undefined,
    }),
  );
  assert.doesNotMatch(text, /acceptance-proof-thumb|<img/);
  assert.match(text, /criterion-evidence-AC-1/);
});

test('evidencePending hides focus buttons and inline screenshot thumbnails', () => {
  const model = createEvidenceReviewModel({
    criteria: [{ id: 'AC-1', text: 'Pending criterion' }],
    evidenceLinks: [{ id: 'AC-1', evidence: ['artifacts/proof.png'] }],
    evidencePending: true,
  });
  const text = litText(
    renderAcceptancePanel(ledger([]), {
      evidenceModel: model,
      evidenceHref: (path) => `/api/run-artifact?path=${path}`,
      openEvidence: () => undefined,
    }),
  );
  assert.doesNotMatch(text, /criterion-evidence-AC-1|acceptance-proof-thumb|<img/);
});

test('non-recipe follow-up runs render neutral Not run rows, calm Not run package status, and clickable priorFamilyProof notice', () => {
  const model = createEvidenceReviewModel({
    contractVersion: 1,
    noRecipeExpected: true,
    criteria: [
      { id: 'AC-1', text: 'First follow-up criterion' },
      { id: 'AC-2', text: 'Second follow-up criterion' },
    ],
  });
  const inputs = acceptancePanelInputs({
    run: { flowType: 'pr-complete', decisions: [], engineState: undefined },
    evidenceModel: model,
    acceptanceCriteria: [
      { id: 'AC-1', text: 'First follow-up criterion' },
      { id: 'AC-2', text: 'Second follow-up criterion' },
    ],
    priorFamilyProof: {
      runId: 'abcdef12-3456-7890-abcd-ef1234567890',
      headSha: '9876543210fedcba9876543210fedcba98765432',
      provenCount: 2,
      totalCount: 2,
      hasRecipe: true,
    },
  });
  assert.ok(inputs);
  assert.equal(inputs.unassessedAsNotRun, true);
  const { ledger: panelLedger, ...options } = inputs;
  const text = litText(renderAcceptancePanel(panelLedger, options));
  assert.match(text, /data-state=untestable[^>]*>Not run</);
  assert.doesNotMatch(text, /✕ Not proven/);
  assert.match(text, /data-status=Not run/);
  assert.match(text, /data-tone=info/);
  assert.doesNotMatch(text, /Refresh the gate package/);
  assert.match(text, /acceptance-prior-family-proof/);
  assert.match(text, /#sessions\?kind=run&run=abcdef12-3456-7890-abcd-ef1234567890/);
  assert.match(text, /abcdef12 @ 9876543/);
  assert.match(text, /\(2\/2\)/);
});

test('active publish gate keeps red Not proven badge for unassessed criteria', () => {
  const inputs = acceptancePanelInputs({
    run: {
      flowType: 'dev',
      decisions: [
        {
          id: 'gate-1',
          type: 'engine_human_gate',
          title: 'Publish',
          description: '',
          actions: [],
          createdAt: '2026-11-01T00:00:00Z',
          payload: {
            kind: 'ready',
            repo: 'owner/repo',
            prNumber: 1,
            branch: 'feat/test',
            workerReport: '',
            diffStat: { files: 1, additions: 1, deletions: 0 },
          },
        },
      ],
      engineState: undefined,
    },
    acceptanceCriteria: [{ id: 'AC-1', text: 'Unproven gate criterion' }],
  });
  assert.ok(inputs);
  assert.equal(inputs.unassessedAsNotRun, undefined);
  const { ledger: panelLedger, ...options } = inputs;
  const text = litText(renderAcceptancePanel(panelLedger, options));
  assert.match(text, /data-state=issue[^>]*>✕ Not proven</);
});

test('Replay prior recipe (0 LLM) button renders when replayable with recipe_run and dispatches click with ancestor runId', () => {
  const replayedSourceIds: string[] = [];
  const tpl = renderAcceptancePanel(ledger([]), {
    criteria: [{ id: 'AC-1', text: 'Follow-up criterion' }],
    unassessedAsNotRun: true,
    priorFamilyProof: {
      runId: 'ancestor-1111-2222-3333-444455556666',
      headSha: 'abc1234567890',
      provenCount: 1,
      totalCount: 1,
      hasRecipe: true,
      canReplay: true,
    },
    replayPriorRecipe: {
      onReplay: (sourceRunId) => {
        replayedSourceIds.push(sourceRunId);
      },
    },
  });
  const text = litText(tpl);
  assert.match(text, /data-testid="acceptance-replay-prior-recipe"/);
  assert.match(text, /Replay prior recipe \(0 LLM\)/);
  const clicks = litBindings(tpl, '@click=');
  assert.equal(clicks.length, 1);
  (clicks[0] as () => void)();
  assert.deepEqual(replayedSourceIds, ['ancestor-1111-2222-3333-444455556666']);
});

test('Replay prior recipe (0 LLM) button is hidden when recipe_run is unavailable, hasRecipe is false, or all criteria are already proven', () => {
  const noop = { onReplay: () => undefined };
  const noHookText = litText(
    renderAcceptancePanel(ledger([]), {
      criteria: [{ id: 'AC-1', text: 'Follow-up criterion' }],
      priorFamilyProof: {
        runId: 'ancestor-1',
        provenCount: 1,
        totalCount: 1,
        hasRecipe: true,
      },
      replayPriorRecipe: noop,
    }),
  );
  assert.doesNotMatch(noHookText, /acceptance-replay-prior-recipe/);

  const noRecipeText = litText(
    renderAcceptancePanel(ledger([]), {
      criteria: [{ id: 'AC-1', text: 'Follow-up criterion' }],
      priorFamilyProof: {
        runId: 'ancestor-1',
        provenCount: 1,
        totalCount: 1,
        hasRecipe: false,
        canReplay: true,
      },
      replayPriorRecipe: { ...noop, recipeRunSupported: true },
    }),
  );
  assert.doesNotMatch(noRecipeText, /acceptance-replay-prior-recipe/);

  const allProvenText = litText(
    renderAcceptancePanel(ledger([criterion({ id: 'AC-1', verdict: 'proven' })]), {
      criteria: [{ id: 'AC-1', text: 'Already proven' }],
      priorFamilyProof: {
        runId: 'ancestor-1',
        provenCount: 1,
        totalCount: 1,
        hasRecipe: true,
        canReplay: true,
      },
      replayPriorRecipe: noop,
    }),
  );
  assert.doesNotMatch(allProvenText, /acceptance-replay-prior-recipe/);
  assert.doesNotMatch(allProvenText, /acceptance-prior-family-proof/);
});

test('Replay prior recipe notice shows running feedback and inline error state', () => {
  const runningText = litText(
    renderAcceptancePanel(ledger([]), {
      criteria: [{ id: 'AC-1', text: 'Follow-up criterion' }],
      priorFamilyProof: {
        runId: 'ancestor-1',
        provenCount: 1,
        totalCount: 1,
        hasRecipe: true,
        canReplay: true,
      },
      replayPriorRecipe: {
        running: true,
        onReplay: () => undefined,
      },
    }),
  );
  assert.match(runningText, /Replaying prior recipe…/);

  const errorText = litText(
    renderAcceptancePanel(ledger([]), {
      criteria: [{ id: 'AC-1', text: 'Follow-up criterion' }],
      priorFamilyProof: {
        runId: 'ancestor-1',
        provenCount: 1,
        totalCount: 1,
        hasRecipe: true,
        canReplay: true,
      },
      replayPriorRecipe: {
        running: false,
        error: 'Slot slot-1 is not warm',
        onReplay: () => undefined,
      },
    }),
  );
  assert.match(errorText, /acceptance-prior-replay-error/);
  assert.match(errorText, /Slot slot-1 is not warm/);
});
