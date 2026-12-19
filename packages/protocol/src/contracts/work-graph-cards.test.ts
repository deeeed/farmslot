import assert from 'node:assert/strict';
import test from 'node:test';

import {
  clampWorkGraphCardReceiptSummary,
  collectPinnedPlanCards,
  executePlanCardReply,
  formatPlanCardLeadReply,
  MAX_CARD_JSON_CHARS,
  MAX_VISUAL_HTML_BYTES,
  resolvePlanCardLeadTarget,
  sortWorkGraphCards,
  validateVisualCardHtml,
  validateWorkGraphCardPayload,
  WORK_GRAPH_CARD_RECEIPT_SUMMARY_MAX_CHARS,
  type WorkGraphCard,
  workGraphCardReceiptToInteractiveReceipt,
} from '../index.js';
import { sanitizeStyleContent } from '../visual-card-css.js';

const DIGEST = 'a'.repeat(64);

test('validateWorkGraphCardPayload accepts all 7 allowed ADR-073 card kinds and binds cardId', () => {
  const cases: readonly unknown[] = [
    {
      version: 1,
      kind: 'visual',
      title: 'Live pipeline status',
      html: '<div class="card"><h3 id="h1">Status</h3><svg viewBox="0 0 100 40"><rect x="2" y="2" width="96" height="36" rx="6" /></svg><a href="#h1">Jump</a></div>',
      annotatable: true,
    },
    {
      version: 1,
      kind: 'navigate',
      title: 'Jump to run',
      links: [{ label: 'Run evidence', target: { view: 'run', runId: 'run-1', tab: 'evidence' } }],
    },
    {
      version: 1,
      kind: 'choice',
      title: 'Select rollout',
      questions: [
        {
          id: 'track',
          prompt: 'Pick track',
          options: [{ label: 'Canary', recommended: true }, { label: 'Full' }],
        },
      ],
    },
    {
      version: 1,
      kind: 'confirm',
      title: 'Confirm rebase',
      severity: 'warning',
      steps: ['Fetch main', 'Rebase branch'],
      confirmLabel: 'Confirm',
      cancelLabel: 'Cancel',
    },
    {
      version: 1,
      kind: 'review-gate',
      title: 'Gate #42',
      runId: 'run-42',
      bundleDigest: DIGEST,
      claims: [{ id: 'c1', label: 'CDP green', verdict: 'proven' }],
      media: [
        {
          kind: 'image',
          label: 'After',
          runId: 'run-42',
          artifactPath: 'artifacts/after.png',
          bundleDigest: DIGEST,
        },
      ],
      actions: [
        { id: 'approve', label: 'Approve', tone: 'primary' },
        { id: 'hold', label: 'Hold', tone: 'neutral' },
      ],
    },
    {
      version: 1,
      kind: 'media',
      title: 'Proof screenshots',
      items: [
        {
          kind: 'image',
          label: 'Plan view',
          runId: 'run-7',
          artifactPath: 'artifacts/plan.png',
        },
      ],
    },
    {
      version: 1,
      kind: 'diff',
      title: 'Patch diff',
      summary: { filesChanged: 1, additions: 10, deletions: 2 },
      files: [{ path: 'packages/protocol/src/index.ts', additions: 10, deletions: 2 }],
    },
  ];

  for (const raw of cases) {
    const res = validateWorkGraphCardPayload(raw, 'lead-card-1');
    assert.equal(res.ok, true, `expected valid card: ${JSON.stringify(raw)}`);
    if (res.ok) {
      assert.equal(res.card.id, 'lead-card-1');
      assert.ok(res.bytes > 0);
    }
  }
});

test('validateWorkGraphCardPayload fails closed on disallowed kinds, unknown keys, unsafe paths, and oversized payloads', () => {
  // Disallowed kind (`dispatch` cannot execute directly from Plan cards)
  const dispatchRes = validateWorkGraphCardPayload({
    version: 1,
    kind: 'dispatch',
    title: 'Direct launch',
    project: 'farmslot-farm',
    task: '123',
    allowDirectDispatch: true,
  });
  assert.equal(dispatchRes.ok, false);

  // Unknown envelope/card key
  const unknownKeyRes = validateWorkGraphCardPayload({
    version: 1,
    kind: 'navigate',
    title: 'Bad key',
    links: [{ label: 'Settings', target: { view: 'settings' } }],
    extraSmuggledField: true,
  });
  assert.equal(unknownKeyRes.ok, false);

  // Unsafe media artifact paths (traversal, absolute, URL scheme)
  for (const badPath of [
    '../secret.png',
    '/etc/passwd.png',
    'https://evil.test/a.png',
    'a\\b.png',
  ]) {
    const res = validateWorkGraphCardPayload({
      version: 1,
      kind: 'media',
      title: 'Bad media',
      items: [{ kind: 'image', label: 'Oops', runId: 'run-1', artifactPath: badPath }],
    });
    assert.equal(res.ok, false, `expected rejection for artifactPath=${badPath}`);
  }

  // Non-visual payload exceeding ADR-073 MAX_CARD_JSON_CHARS
  const hugeChoice = {
    version: 1,
    kind: 'choice',
    title: 'Oversized',
    detail: 'x'.repeat(MAX_CARD_JSON_CHARS),
    questions: [{ id: 'q1', prompt: 'Pick', options: [{ label: 'A' }] }],
  };
  assert.equal(validateWorkGraphCardPayload(hugeChoice).ok, false);

  // Visual HTML exceeding ADR-073 MAX_VISUAL_HTML_BYTES
  const hugeVisual = {
    version: 1,
    kind: 'visual',
    title: 'Too large',
    html: `<div>${'a'.repeat(MAX_VISUAL_HTML_BYTES + 10)}</div>`,
    annotatable: true,
  };
  assert.equal(validateWorkGraphCardPayload(hugeVisual).ok, false);
});

test('validateVisualCardHtml rejects scripts, event handlers, external URLs, and unsafe CSS fail-closed', () => {
  const maliciousPayloads = [
    '<div class="card"><script>alert(1)</script></div>',
    '<div onclick="alert(1)">Click me</div>',
    '<svg><rect onload="fetch(\'https://evil.test\')" width="10" height="10"/></svg>',
    '<a href="https://evil.test">External link</a>',
    '<a href="javascript:alert(1)">JS link</a>',
    '<img src="https://evil.test/tracker.png" alt="track"/>',
    '<img src="data:image/svg+xml,<svg onload=alert(1)></svg>" />',
    '<iframe src="https://evil.test"></iframe>',
    '<style>@import url("https://evil.test/a.css");</style><div>hi</div>',
    '<style>.bg { background: url(https://evil.test/bg.png); }</style><div>hi</div>',
    '<div style="background:url(//evil.test/x.png)">hi</div>',
    '<link rel="stylesheet" href="https://evil.test/a.css">',
    '<script src="https://evil.test/unterminated"',
    '<svg viewBox="0 0 10 10"><rect filter="url(https://evil.test/f.svg#x)" width="10" height="10"/></svg>',
    '<svg viewBox="0 0 10 10"><rect fill="url(https://evil.test/p.svg#g)" width="10" height="10"/></svg>',
    '<svg viewBox="0 0 10 10"><rect clip-path="url(https://evil.test/c.svg#c)" width="10" height="10"/></svg>',
  ];

  for (const html of maliciousPayloads) {
    const res = validateVisualCardHtml(html);
    assert.equal(res.ok, false, `expected fail-closed rejection for: ${html}`);
    const cardRes = validateWorkGraphCardPayload({
      version: 1,
      kind: 'visual',
      title: 'Malicious',
      html,
      annotatable: true,
    });
    assert.equal(cardRes.ok, false, `expected card rejection for: ${html}`);
  }

  // Safe inline data:image/png + SVG xmlns + CSS quoted/unquoted fragment refs + math `<` text
  const safeHtml =
    '<div class="card"><style>.box{fill:url(#g1);filter:url("#shadow");stroke:url(\'#g1\');clip-path:url( #c1 )}</style><p>Latency &lt; 10ms (a < b)</p><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><defs><linearGradient id="g1"><stop offset="0%"/></linearGradient><filter id="shadow"></filter><clipPath id="c1"></clipPath></defs><rect class="box" filter="url(\'#shadow\')" width="10" height="10"/></svg><img src="data:image/png;base64,iVBORw0KGgo=" alt="ok"/><a href="#sec1">Section</a></div>';
  assert.deepEqual(validateVisualCardHtml(safeHtml), { ok: true });

  // Quoted external CSS URLs, image-set/src/image/@font-face, CSS escapes, and unterminated url( fail closed
  for (const badCss of [
    '<style>.x{background:url("https://evil.test/a.png")}</style><div>hi</div>',
    "<style>.x{background:url('javascript:alert(1)')}</style><div>hi</div>",
    '<style>.x{background:url(#unterminated}</style><div>hi</div>',
    '<style>.x{background-image:image-set("https://evil.test/a.png" 1x)}</style><div>hi</div>',
    '<style>.x{background-image:-webkit-image-set("https://evil.test/a.png" 1x)}</style><div>hi</div>',
    '<style>.x{background-image:image("https://evil.test/a.png")}</style><div>hi</div>',
    '<style>.x{background:src("https://evil.test/a.png")}</style><div>hi</div>',
    '<style>@font-face{font-family:x;src:url("https://evil.test/f.woff2")}</style><div>hi</div>',
    '<style>.x{background:\\75 rl("https://evil.test/escaped.png")}</style><div>hi</div>',
  ]) {
    assert.equal(validateVisualCardHtml(badCss).ok, false, `expected rejection for ${badCss}`);
  }
  assert.deepEqual(
    validateVisualCardHtml(
      '<style>.x{background-image:image-set("data:image/png;base64,iVBORw0KGgo=" 1x)}</style><div>ok</div>',
    ),
    { ok: true },
  );
  // Comment preservation: `.metric/**/.active`, comment-wrapped `@import`, and `url("#grad" /* c */)`
  assert.equal(
    sanitizeStyleContent('.metric/**/.active{color:red}'),
    '.metric/**/.active{color:red}',
  );
  assert.equal(
    sanitizeStyleContent('/* No @import here */ .metric {color:red;}'),
    '/* No @import here */ .metric {color:red;}',
  );
  assert.equal(
    sanitizeStyleContent('.box{fill:url("#gradient" /* fill */)}'),
    '.box{fill:url("#gradient" /* fill */)}',
  );
  assert.equal(
    sanitizeStyleContent('@import url("https://evil.test/a.css"); .ok{color:green}'),
    ' .ok{color:green}',
  );
});

test('receipt mapping, deterministic ordering, pinned collection, and rollover-safe Lead reply targeting', () => {
  assert.equal(workGraphCardReceiptToInteractiveReceipt({ receiptStatus: 'open' }), undefined);
  assert.deepEqual(
    workGraphCardReceiptToInteractiveReceipt({
      receiptStatus: 'past',
      receiptSummary: 'Approved canary',
    }),
    { phase: 'submitted', summary: 'Approved canary' },
  );
  assert.deepEqual(workGraphCardReceiptToInteractiveReceipt({ receiptStatus: 'dismissed' }), {
    phase: 'dismissed',
  });

  const makeCard = (overrides: Partial<WorkGraphCard> & { id: string }): WorkGraphCard => ({
    graphId: 'wg_1',
    revision: 1,
    card: {
      version: 1,
      kind: 'navigate',
      title: overrides.id,
      links: [{ label: 'S', target: { view: 'settings' } }],
    },
    slotOrder: 0,
    pinned: true,
    updatedAt: '2026-12-19T00:00:00.000Z',
    receiptStatus: 'open',
    ...overrides,
  });

  const sorted = sortWorkGraphCards([
    makeCard({ id: 'b', slotOrder: 2, pinned: true }),
    makeCard({ id: 'c', slotOrder: 0, pinned: false }),
    makeCard({ id: 'a', slotOrder: 1, pinned: true }),
  ]);
  assert.deepEqual(
    sorted.map((c) => c.id),
    ['a', 'b', 'c'],
  );

  const collected = collectPinnedPlanCards(
    [
      {
        graph: { id: 'wg_1', title: 'Alpha', project: 'p1', status: 'active' },
        cards: [
          makeCard({ id: 'c1', pinned: true }),
          makeCard({ id: 'c_unpinned', pinned: false }),
        ],
      },
      {
        graph: { id: 'wg_2', title: 'Beta', project: 'p1', status: 'active' },
        cards: [makeCard({ id: 'c2', graphId: 'wg_2', pinned: true })],
      },
      {
        graph: { id: 'wg_archived', title: 'Old', project: 'p1', status: 'archived' },
        cards: [makeCard({ id: 'c3', graphId: 'wg_archived', pinned: true })],
      },
    ],
    'wg_2',
  );
  assert.deepEqual(
    collected.map((entry) => `${entry.graphId}:${entry.card.id}`),
    ['wg_2:c2', 'wg_1:c1'],
  );

  // Live Co-Pilot wins over older authorSessionId (rollover-safe)
  const target = resolvePlanCardLeadTarget({
    copilot: {
      status: 'running',
      nativeSession: { sessionId: 'live-copilot-2', executionNodeId: 'macpro' },
    },
    authorSessionId: 'old-copilot-1',
    graphNodes: [
      { kind: 'session', session: { nativeSessionId: 'old-copilot-1', executionNodeId: 'local' } },
    ],
  });
  assert.deepEqual(target, {
    sessionId: 'live-copilot-2',
    executionNodeId: 'macpro',
    via: 'copilot',
  });

  // Fallback ONLY to a live `role: 'lead'` session node (never worker or settled session)
  assert.equal(
    resolvePlanCardLeadTarget({
      copilot: { status: 'stopped' },
      authorSessionId: 'worker-sess-1',
      graphNodes: [
        {
          kind: 'session',
          status: 'running',
          session: { nativeSessionId: 'worker-sess-1', executionNodeId: 'macwork', role: 'worker' },
        },
        {
          kind: 'session',
          status: 'succeeded',
          session: { nativeSessionId: 'dead-lead', executionNodeId: 'macwork', role: 'lead' },
        },
      ],
    }),
    null,
  );

  const fallback = resolvePlanCardLeadTarget({
    copilot: { status: 'stopped' },
    authorSessionId: 'lead-sess-1',
    graphNodes: [
      {
        kind: 'session',
        status: 'running',
        session: { nativeSessionId: 'lead-sess-1', executionNodeId: 'macwork', role: 'lead' },
      },
    ],
  });
  assert.deepEqual(fallback, {
    sessionId: 'lead-sess-1',
    executionNodeId: 'macwork',
    via: 'author-session',
  });

  // Queued pending command maps to ADR-073 `queued` receipt
  assert.deepEqual(
    workGraphCardReceiptToInteractiveReceipt({
      receiptStatus: 'open',
      pendingCommand: { commandId: 'cmd-1', summary: 'Canary' },
    }),
    { phase: 'queued', commandId: 'cmd-1', summary: 'Canary' },
  );

  // Summary clamping
  const longSummary = 'a'.repeat(400);
  assert.equal(
    clampWorkGraphCardReceiptSummary(longSummary).length,
    WORK_GRAPH_CARD_RECEIPT_SUMMARY_MAX_CHARS,
  );

  assert.equal(resolvePlanCardLeadTarget({ copilot: { status: 'stopped' } }), null);
  assert.equal(
    formatPlanCardLeadReply({
      graphId: 'wg_1',
      graphTitle: 'Release Wave',
      cardId: 'status-1',
      replyText: 'Confirmed',
    }),
    '[Plan card wg_1/status-1 (Release Wave)]\nConfirmed',
  );
});

test('executePlanCardReply claims revision before send, keeps queued replies pending, rolls back on send error, and isolates receipt failure', async () => {
  const entry = {
    graphId: 'wg_1',
    graphTitle: 'Wave 44',
    graphProject: 'farmslot-farm',
    card: {
      id: 'pick-1',
      graphId: 'wg_1',
      incarnation: 'inc-1',
      revision: 3,
      card: {
        version: 1 as const,
        kind: 'choice' as const,
        title: 'Rollout',
        questions: [{ id: 'q', prompt: 'Pick', options: [{ label: 'Canary' }] }],
      },
      slotOrder: 0,
      pinned: true,
      updatedAt: '2026-12-19T00:00:00.000Z',
      receiptStatus: 'open' as const,
    },
  };
  const target = { sessionId: 'copilot-1', executionNodeId: 'macpro', via: 'copilot' as const };

  // 1. Queued reply claims open revision, bounds summary, keeps full replyText, does NOT mark past
  const calls: string[] = [];
  let sentText = '';
  let claimedSummaryLen = 0;
  const queued = await executePlanCardReply({
    entry,
    target,
    commandId: 'cmd-q1',
    replyText: 'Full untruncated note '.repeat(30),
    summary: 's'.repeat(450),
    transition: async (input) => {
      calls.push(
        `transition:${input.receiptStatus}:${input.expectedRevision}:${input.pendingCommand?.commandId ?? 'null'}`,
      );
      if (input.pendingCommand) claimedSummaryLen = input.pendingCommand.summary.length;
    },
    send: async (input) => {
      calls.push(`send:${input.commandId}`);
      assert.deepEqual(input.planCardClaim, {
        graphId: 'wg_1',
        cardId: 'pick-1',
        expectedRevision: 3,
        expectedIncarnation: 'inc-1',
      });
      sentText = input.text;
      return { commandId: input.commandId, queued: true, submitted: false, accepted: false };
    },
  });
  assert.equal(queued.status, 'queued');
  assert.deepEqual(calls, ['transition:open:3:cmd-q1', 'send:cmd-q1']);
  assert.equal(claimedSummaryLen, WORK_GRAPH_CARD_RECEIPT_SUMMARY_MAX_CHARS);
  assert.ok(sentText.length > 500);

  // 2a. Confirmed pre-admission rejection (e.g. CONFLICT from expired claim fence) releases claim
  const failCalls: string[] = [];
  const failed = await executePlanCardReply({
    entry,
    target,
    commandId: 'cmd-f1',
    replyText: 'Canary',
    summary: 'Canary',
    transition: async (input) => {
      failCalls.push(
        `transition:${input.receiptStatus}:${input.pendingCommand === null ? `clear:${input.expectedPendingCommandId}` : 'claim'}`,
      );
    },
    send: async () => {
      throw Object.assign(new Error('claim expired'), { code: 'CONFLICT' });
    },
  });
  assert.equal(failed.status, 'failed');
  assert.deepEqual(failCalls, ['transition:open:claim', 'transition:open:clear:cmd-f1']);

  // 2b. Uncertain transport failure (timeout/disconnect) KEEPS claim so reconciler resolves it
  const uncertainCalls: string[] = [];
  const uncertain = await executePlanCardReply({
    entry,
    target,
    commandId: 'cmd-u1',
    replyText: 'Canary',
    summary: 'Canary',
    transition: async (input) => {
      uncertainCalls.push(
        `transition:${input.receiptStatus}:${input.pendingCommand === null ? 'clear' : 'claim'}`,
      );
    },
    send: async () => {
      throw new Error('Request native.session.send timed out after 30000ms');
    },
  });
  assert.equal(uncertain.status, 'queued');
  if (uncertain.status === 'queued') assert.equal(uncertain.commandId, 'cmd-u1');
  assert.deepEqual(uncertainCalls, ['transition:open:claim']);

  // 3. Receipt persistence error after delivery keeps status='submitted' (never invites duplicate send)
  let step = 0;
  const receiptErr = await executePlanCardReply({
    entry,
    target,
    commandId: 'cmd-r1',
    replyText: 'Canary',
    summary: 'Canary',
    transition: async () => {
      step += 1;
      if (step === 2) throw new Error('disk busy');
    },
    send: async (input) => ({
      commandId: input.commandId,
      submitted: true,
      accepted: true,
    }),
  });
  assert.equal(receiptErr.status, 'submitted');
  assert.match(receiptErr.error ?? '', /Reply delivered.*receipt failed/);

  // 4. Visual card annotation tracks pendingCommand with keepOpenOnSubmit=true and keeps card open
  const visualEntry = {
    ...entry,
    card: {
      ...entry.card,
      id: 'vis-1',
      card: {
        version: 1 as const,
        kind: 'visual' as const,
        title: 'Pipeline',
        html: '<div>ok</div>',
        annotatable: true,
      },
    },
  };
  const visualTransitions: Array<{
    status: string;
    keepOpen?: boolean;
    cleared: boolean;
  }> = [];
  const visualQueued = await executePlanCardReply({
    entry: visualEntry,
    target,
    commandId: 'cmd-v1',
    replyText: 'Annotation note',
    summary: 'Annotation note',
    transition: async (input) => {
      visualTransitions.push({
        status: input.receiptStatus,
        keepOpen: input.pendingCommand ? input.pendingCommand.keepOpenOnSubmit : undefined,
        cleared: input.pendingCommand === null,
      });
    },
    send: async (input) => ({
      commandId: input.commandId,
      queued: true,
      submitted: false,
      accepted: false,
    }),
  });
  assert.equal(visualQueued.status, 'queued');
  assert.deepEqual(visualTransitions, [{ status: 'open', keepOpen: true, cleared: false }]);

  const visualImmediateTransitions: Array<{ status: string; cleared: boolean }> = [];
  const visualSubmitted = await executePlanCardReply({
    entry: visualEntry,
    target,
    commandId: 'cmd-v2',
    replyText: 'Annotation note 2',
    summary: 'Annotation note 2',
    transition: async (input) => {
      visualImmediateTransitions.push({
        status: input.receiptStatus,
        cleared: input.pendingCommand === null,
      });
    },
    send: async (input) => ({
      commandId: input.commandId,
      submitted: true,
      accepted: true,
    }),
  });
  assert.equal(visualSubmitted.status, 'submitted');
  assert.deepEqual(visualImmediateTransitions, [
    { status: 'open', cleared: false },
    { status: 'open', cleared: true },
  ]);
});
