import assert from 'node:assert/strict';
import test from 'node:test';

import type { Href } from 'expo-router';

import {
  NOT_A_WEB_LINK_MESSAGE,
  openResolvedClipLink,
  resolveActionableClipLink,
  resolveClipLink,
  UNSUPPORTED_FARMSLOT_LINK_MESSAGE,
} from './clip-link';
import {
  clearCompanionCopilotDrafts,
  companionCopilotWorkspaceKey,
  consumeCompanionCopilotDraft,
  MAX_COMPANION_COPILOT_DRAFT_LENGTH,
} from './copilot-handoff';
import { clearCompanionCopilotDraft, takeCompanionCopilotDraftEntry } from './copilot-ops-dock';

test('resolves external http(s) URLs with host label and rejects unsafe schemes', () => {
  assert.deepEqual(resolveClipLink('https://play.google.com/store/apps/details?id=net.siteed'), {
    kind: 'external',
    href: 'https://play.google.com/store/apps/details?id=net.siteed',
    host: 'play.google.com',
    label: 'Open',
    subtitle: 'play.google.com',
  });
  assert.equal(resolveClipLink('http://example.com/path')?.kind, 'external');

  for (const invalid of [
    'javascript:alert(1)',
    'data:text/html,<b>hi</b>',
    'file:///etc/hosts',
    'mailto:ops@example.com',
    'tel:+15551234',
    'intent://scan/#Intent;end',
    'not a link',
    'https://example.com trailing',
  ]) {
    assert.equal(resolveClipLink(invalid), undefined, invalid);
    assert.equal(resolveActionableClipLink(invalid), undefined, invalid);
  }
});

test('opens a former slot recipe drawer link on the evidence it names', () => {
  const digest = 'a'.repeat(64);
  const selection =
    'recipeRun=artifacts%2Frecipe-runs%2Frecipe-1&recipeArtifact=a.png&recipeNode=setup:check&recipeEvidenceMode=all';
  const pins = `snapshotDecision=dec-1&snapshotBundle=${digest}`;
  const slotLink = (query: string) => {
    const link = resolveClipLink(`farmslot://view/#slot/slot-1?${query}`);
    return link?.kind === 'in-app' && link.target.kind === 'route' ? link.target.route : link?.kind;
  };
  const filter = { recipeEvidenceMode: 'all' };
  const kept = {
    ...filter,
    runId: 'run-42',
    recipeRun: 'artifacts/recipe-runs/recipe-1',
    recipeNode: 'setup:check',
    evidenceDecision: 'dec-1',
    bundleDigest: digest,
  };
  assert.deepEqual(slotLink(`runId=run-42&${selection}&${pins}`), {
    pathname: '/workspace/run/[runId]/evidence',
    params: { ...kept, artifact: 'a.png' },
  });
  assert.deepEqual(slotLink(`runId=run-42&${selection}&recipeViewer=1&${pins}`), {
    pathname: '/evidence/[runId]',
    params: { ...kept, evidence: 'a.png' },
  });
  assert.equal(
    slotLink(`runId=run-42&${selection}&snapshotBundle=nope`),
    'unsupported-deeplink',
    'never the current evidence instead',
  );
  // Without a run, the slot's own run is still to be looked up.
  assert.deepEqual(slotLink(`${selection}&recipeViewer=1`), {
    pathname: '/workspace/slot/[slotId]/slot',
    params: {
      slotId: 'slot-1',
      recipeRun: kept.recipeRun,
      artifact: 'a.png',
      recipeNode: 'setup:check',
      ...filter,
      recipeViewer: '1',
    },
  });
  // It would show that run's current evidence, so a saved snapshot is not opened there.
  for (const pin of [pins, `snapshotBundle=${digest}`, 'snapshotBundle=nope'])
    for (const selector of [
      'recipeRun=rr-1',
      'recipeArtifact=a.png',
      'recipeViewer=1',
      'recipeNode=check',
      'recipeDependency=d',
      'reviewDrawer=recipe',
    ])
      assert.equal(slotLink(`${selector}&${pin}`), 'unsupported-deeplink', `${selector}&${pin}`);
});

test('resolves Command Center view hash deep links including snapshot pins, selected runs, and recipe artifacts', () => {
  assert.deepEqual(
    resolveClipLink(
      'farmslot-dev://view/#slot/macpro-audiolab-1?runId=run-42&recipeRun=rr:1&recipeArtifact=artifacts%2Freport.md',
    ),
    {
      kind: 'in-app',
      href: 'farmslot-dev://view/#slot/macpro-audiolab-1?runId=run-42&recipeRun=rr:1&recipeArtifact=artifacts%2Freport.md',
      target: {
        kind: 'route',
        route: {
          pathname: '/workspace/run/[runId]/evidence',
          params: {
            runId: 'run-42',
            recipeRun: 'rr:1',
            artifact: 'artifacts/report.md',
          },
        },
      },
      label: 'Open in app',
      subtitle: 'Farmslot · Run run-42',
    },
  );

  // A replay without a recorded id is named by its folder.
  const replayed = resolveClipLink(
    'farmslot://view/#run/run-42?panel=evidence&recipeRun=artifacts%2Frecipe-runs%2Frecipe-1&recipeArtifact=a.png',
  );
  assert.ok(replayed?.kind === 'in-app' && replayed.target.kind === 'route');
  assert.deepEqual(replayed.target.route, {
    pathname: '/workspace/run/[runId]/evidence',
    params: { runId: 'run-42', recipeRun: 'artifacts/recipe-runs/recipe-1', artifact: 'a.png' },
  });

  const digest = 'a'.repeat(64);
  assert.deepEqual(
    resolveClipLink(
      `farmslot://view/#run/run-99?panel=evidence&snapshotDecision=dec-hist-1&snapshotBundle=${digest}`,
    ),
    {
      kind: 'in-app',
      href: `farmslot://view/#run/run-99?panel=evidence&snapshotDecision=dec-hist-1&snapshotBundle=${digest}`,
      target: {
        kind: 'route',
        route: {
          pathname: '/workspace/run/[runId]/evidence',
          params: {
            runId: 'run-99',
            evidenceDecision: 'dec-hist-1',
            bundleDigest: digest,
          },
        },
      },
      label: 'Open in app',
      subtitle: 'Farmslot · Run run-99',
    },
  );

  // Desktop Copy Link from the Runs drawer preserves `#runs?run=<id>` and historical pins.
  assert.deepEqual(
    resolveClipLink(
      `farmslot://view/#runs?status=done&run=run-12&tab=diff&snapshotDecision=dec-12&snapshotBundle=${digest}`,
    ),
    {
      kind: 'in-app',
      href: `farmslot://view/#runs?status=done&run=run-12&tab=diff&snapshotDecision=dec-12&snapshotBundle=${digest}`,
      target: {
        kind: 'route',
        route: {
          pathname: '/workspace/run/[runId]/diff',
          params: {
            runId: 'run-12',
            evidenceDecision: 'dec-12',
            bundleDigest: digest,
          },
        },
      },
      label: 'Open in app',
      subtitle: 'Farmslot · Run run-12',
    },
  );

  // The run list and the workbench share `#terminal` with the terminals; a drop keeps their view.
  for (const [link, route] of [
    [
      'view/#terminal?kind=run&run=run-12&snapshotDecision=dec-12',
      {
        pathname: '/workspace/run/[runId]/evidence',
        params: { runId: 'run-12', evidenceDecision: 'dec-12' },
      },
    ],
    // A named file opens in the viewer, as the same link does from outside the app.
    ...['terminal?kind=run&run=r1&', 'run/r1?'].map((view) => [
      `view/#${view}artifactRun=r1&artifact=a.md&artifactAc=AC-1&recipeRun=rr-1&snapshotDecision=dec-12`,
      {
        pathname: '/evidence/[runId]',
        params: {
          runId: 'r1',
          evidenceDecision: 'dec-12',
          evidence: 'a.md',
          ac: 'AC-1',
          recipeRun: 'rr-1',
        },
      },
    ]),
    ...['run/r1?', 'runs?run=r1&', 'terminal?kind=run&run=r1&'].map((view) => [
      `view/#${view}artifactRun=r1&artifact=a.md&reviewDecision=dec-old`,
      {
        pathname: '/workspace/run/[runId]/evidence',
        params: { runId: 'r1', artifact: 'a.md', evidenceDecision: 'dec-old' },
      },
    ]),
    ['view/#terminal?kind=run&status=failed', '/(tabs)/runs?status=failed'],
    ['view/#runs?runsTab=all&q=deploy', '/(tabs)/runs?runsTab=all&q=deploy'],
    ['view/#sessions?kind=run', '/(tabs)/runs'],
    [
      'view/#sessions?kind=run&runsTab=all&status=failed&q=deploy',
      '/(tabs)/runs?runsTab=all&status=failed&q=deploy',
    ],
    ...['sessions', 'terminal'].map((head) => [
      `view/#${head}?kind=run&run=run-12`,
      { pathname: '/workspace/run/[runId]/evidence', params: { runId: 'run-12' } },
    ]),
    ['view/#sessions?facet=runs&sel=run%3Ar1', '/(tabs)/workers?facet=runs&sel=run%3Ar1'],
    ['view/#terminal?sel=run%3Ar1', '/(tabs)/workers?sel=run%3Ar1&facet=all'],
    ['view/#sessions?token=x', '/(tabs)/workers'],
    [
      'view/#sessions/slot-1',
      { pathname: '/workspace/slot/[slotId]/terminal', params: { slotId: 'slot-1' } },
    ],
    // What Companion itself shares.
    ['runs?kind=run&status=failed', '/(tabs)/runs?status=failed'],
    ['workers?facet=all&sessionQuery=deploy', '/(tabs)/workers?facet=all&sessionQuery=deploy'],
  ] as [string, unknown][]) {
    const resolved = resolveClipLink(`farmslot://${link}`);
    assert.deepEqual(
      resolved?.kind === 'in-app' && resolved.target.kind === 'route' && resolved.target.route,
      route,
      link,
    );
  }

  assert.deepEqual(resolveClipLink('farmslot-preview://view/#runs'), {
    kind: 'in-app',
    href: 'farmslot-preview://view/#runs',
    target: { kind: 'route', route: '/(tabs)/runs' },
    label: 'Open in app',
    subtitle: 'Farmslot · Runs',
  });

  assert.deepEqual(resolveClipLink('farmslot://view/#inbox'), {
    kind: 'in-app',
    href: 'farmslot://view/#inbox',
    target: { kind: 'route', route: '/(tabs)/inbox' },
    label: 'Open in app',
    subtitle: 'Farmslot · Inbox',
  });

  assert.deepEqual(resolveClipLink('farmslot://view/#decisions?gate=dec-7'), {
    kind: 'in-app',
    href: 'farmslot://view/#decisions?gate=dec-7',
    target: { kind: 'route', route: { pathname: '/decision/[id]', params: { id: 'dec-7' } } },
    label: 'Open in app',
    subtitle: 'Farmslot · Decision dec-7',
  });

  assert.deepEqual(resolveClipLink('farmslot://view/#fleet'), {
    kind: 'in-app',
    href: 'farmslot://view/#fleet',
    target: { kind: 'route', route: '/(tabs)/fleet' },
    label: 'Open in app',
    subtitle: 'Farmslot · Fleet',
  });

  assert.deepEqual(resolveClipLink('farmslot://view/#prs'), {
    kind: 'in-app',
    href: 'farmslot://view/#prs',
    target: { kind: 'route', route: '/(tabs)/prs' },
    label: 'Open in app',
    subtitle: 'Farmslot · PRs',
  });

  assert.deepEqual(
    resolveClipLink('farmslot://view/#native?sessionId=sess-1&executionNodeId=local'),
    {
      kind: 'in-app',
      href: 'farmslot://view/#native?sessionId=sess-1&executionNodeId=local',
      target: {
        kind: 'route',
        route: {
          pathname: '/native',
          params: { sessionId: 'sess-1', executionNodeId: 'local' },
        },
      },
      label: 'Open in app',
      subtitle: 'Farmslot · Session sess-1',
    },
  );
  // A copied Live Plan link keeps the registered `livePlan` panel state through link intake.
  assert.deepEqual(
    resolveClipLink('farmslot://view/#native?sessionId=sess-1&executionNodeId=local&livePlan=open'),
    {
      kind: 'in-app',
      href: 'farmslot://view/#native?sessionId=sess-1&executionNodeId=local&livePlan=open',
      target: {
        kind: 'route',
        route: {
          pathname: '/native',
          params: { sessionId: 'sess-1', executionNodeId: 'local', livePlan: 'open' },
        },
      },
      label: 'Open in app',
      subtitle: 'Farmslot · Session sess-1',
    },
  );

  // So does a Work Inspector link, with its tab; an unknown tab is dropped.
  for (const [value, kept] of [
    ['git', 'git'],
    ['nope', undefined],
  ]) {
    const link = resolveClipLink(
      `farmslot://view/#native?sessionId=sess-1&executionNodeId=local&workPanel=${value}`,
    );
    assert.ok(link?.kind === 'in-app' && link.target.kind === 'route');
    assert.deepEqual(link.target.route, {
      pathname: '/native',
      params: {
        sessionId: 'sess-1',
        executionNodeId: 'local',
        ...(kept ? { workPanel: kept } : {}),
      },
    });
  }

  // Reviewer terminal hash links keep run + contextId instead of opening the Sessions picker.
  assert.deepEqual(
    resolveClipLink('farmslot://view/#terminal?run=review-run&contextId=retained-reviewer'),
    {
      kind: 'in-app',
      href: 'farmslot://view/#terminal?run=review-run&contextId=retained-reviewer',
      target: {
        kind: 'route',
        route: {
          pathname: '/terminal/worker',
          params: { runId: 'review-run', contextId: 'retained-reviewer' },
        },
      },
      label: 'Open in app',
      subtitle: 'Farmslot · Terminal review-run',
    },
  );

  // `artifactBundle` is a single file preview selector and must NOT pin the run-wide `bundleDigest`.
  assert.deepEqual(resolveClipLink(`farmslot://view/#run/run-5?artifactBundle=${digest}`), {
    kind: 'in-app',
    href: `farmslot://view/#run/run-5?artifactBundle=${digest}`,
    target: {
      kind: 'route',
      route: { pathname: '/workspace/run/[runId]/evidence', params: { runId: 'run-5' } },
    },
    label: 'Open in app',
    subtitle: 'Farmslot · Run run-5',
  });
});

test('resolves direct Companion deep links including triple-slash links, Co-Pilot drafts with trailing punctuation, and native draft handoffs', () => {
  assert.deepEqual(
    resolveClipLink('farmslot://copilot?draft=Inspect%20failing%20slot%20macpro-1!'),
    {
      kind: 'in-app',
      href: 'farmslot://copilot?draft=Inspect%20failing%20slot%20macpro-1!',
      target: { kind: 'copilot-draft', draft: 'Inspect failing slot macpro-1!' },
      label: 'Open in app',
      subtitle: 'Farmslot · Co-Pilot draft',
    },
  );

  assert.deepEqual(resolveClipLink('farmslot-dev://copilot?prompt=Summarize%20PR%20queue.'), {
    kind: 'in-app',
    href: 'farmslot-dev://copilot?prompt=Summarize%20PR%20queue.',
    target: { kind: 'copilot-draft', draft: 'Summarize PR queue.' },
    label: 'Open in app',
    subtitle: 'Farmslot · Co-Pilot draft',
  });

  assert.deepEqual(resolveClipLink('farmslot://copilot'), {
    kind: 'in-app',
    href: 'farmslot://copilot',
    target: { kind: 'route', route: '/(tabs)/copilot' },
    label: 'Open in app',
    subtitle: 'Farmslot · Co-Pilot',
  });

  // Native drafts stay outside route params and bind to their target session.
  assert.deepEqual(
    resolveClipLink('farmslot://native?sessionId=sess-9&executionNodeId=local&draft=Check%20now!'),
    {
      kind: 'in-app',
      href: 'farmslot://native?sessionId=sess-9&executionNodeId=local&draft=Check%20now!',
      target: {
        kind: 'native-draft',
        route: {
          pathname: '/native',
          params: { sessionId: 'sess-9', executionNodeId: 'local' },
        },
        draft: 'Check now!',
        sessionId: 'sess-9',
      },
      label: 'Open in app',
      subtitle: 'Farmslot · Session sess-9',
    },
  );

  // Focused PRs, PR automation notifications, and pinned evidence links keep their selectors.
  assert.deepEqual(resolveClipLink('farmslot:///prs?pr=23&repo=deeeed%2Ffarmslot'), {
    kind: 'in-app',
    href: 'farmslot:///prs?pr=23&repo=deeeed%2Ffarmslot',
    target: {
      kind: 'route',
      route: { pathname: '/(tabs)/prs', params: { pr: '23', repo: 'deeeed/farmslot' } },
    },
    label: 'Open in app',
    subtitle: 'Farmslot · PR #23',
  });
  assert.deepEqual(
    resolveClipLink('farmslot://pr-automation?notificationId=notif-1&monitorId=mon-2'),
    {
      kind: 'in-app',
      href: 'farmslot://pr-automation?notificationId=notif-1&monitorId=mon-2',
      target: {
        kind: 'route',
        route: {
          pathname: '/pr-automation',
          params: { notificationId: 'notif-1', monitorId: 'mon-2' },
        },
      },
      label: 'Open in app',
      subtitle: 'Farmslot · PR monitoring',
    },
  );
  const evDigest = 'b'.repeat(64);
  assert.deepEqual(
    resolveClipLink(
      `farmslot://evidence/run-4?evidence=artifacts%2Fshot.png&evidenceDecision=dec-4&evidenceExecution=exec-1&bundleDigest=${evDigest}`,
    ),
    {
      kind: 'in-app',
      href: `farmslot://evidence/run-4?evidence=artifacts%2Fshot.png&evidenceDecision=dec-4&evidenceExecution=exec-1&bundleDigest=${evDigest}`,
      target: {
        kind: 'route',
        route: {
          pathname: '/evidence/[runId]',
          params: {
            runId: 'run-4',
            evidence: 'artifacts/shot.png',
            evidenceDecision: 'dec-4',
            evidenceExecution: 'exec-1',
            bundleDigest: evDigest,
          },
        },
      },
      label: 'Open in app',
      subtitle: 'Farmslot · Evidence run-4',
    },
  );

  assert.deepEqual(resolveClipLink('farmslot-development:///run/run-5?panel=diff'), {
    kind: 'in-app',
    href: 'farmslot-development:///run/run-5?panel=diff',
    target: {
      kind: 'route',
      route: { pathname: '/workspace/run/[runId]/diff', params: { runId: 'run-5' } },
    },
    label: 'Open in app',
    subtitle: 'Farmslot · Run run-5',
  });

  assert.deepEqual(resolveClipLink('farmslot://slot/macwork-1?runId=run-2'), {
    kind: 'in-app',
    href: 'farmslot://slot/macwork-1?runId=run-2',
    target: {
      kind: 'route',
      route: {
        pathname: '/workspace/slot/[slotId]/slot',
        params: { slotId: 'macwork-1', runId: 'run-2' },
      },
    },
    label: 'Open in app',
    subtitle: 'Farmslot · Slot macwork-1 · Run run-2',
  });

  const payload = JSON.stringify({ type: 'farmslot.gateway-pairing.v1', profiles: [] });
  assert.deepEqual(resolveClipLink(`farmslot://pair?payload=${encodeURIComponent(payload)}`), {
    kind: 'in-app',
    href: `farmslot://pair?payload=${encodeURIComponent(payload)}`,
    target: { kind: 'route', route: { pathname: '/pair', params: { payload } } },
    label: 'Open in app',
    subtitle: 'Farmslot · Pair device',
  });

  for (const [href, expectedRoute] of [
    ['farmslot://runs', '/(tabs)/runs'],
    ['farmslot://home', '/(tabs)/home'],
    ['farmslot://view/#home', '/(tabs)/home'],
    ['farmslot://dispatch', '/dispatch-queue'],
    ['farmslot://dispatch-queue', '/dispatch-queue'],
    ['farmslot://work-graphs', '/work-graphs'],
    ['farmslot://fleet', '/(tabs)/fleet'],
    ['farmslot://prs', '/(tabs)/prs'],
    ['farmslot://inbox', '/(tabs)/inbox'],
    ['farmslot://workers', '/(tabs)/workers'],
    ['farmslot://settings', '/(tabs)/settings'],
  ] as const) {
    const resolved = resolveClipLink(href);
    assert.equal(resolved?.kind, 'in-app', href);
    if (resolved?.kind === 'in-app') {
      assert.deepEqual(resolved.target, { kind: 'route', route: expectedRoute }, href);
    }
  }
});

test('fails safely on unknown, malformed, or invalid-pin Farmslot deep links without becoming actionable', () => {
  for (const unsupportedHref of [
    'farmslot://unknown/path',
    'farmslot-dev://view/#unknown/1',
    'farmslot-dev://view/#config/pools',
    'farmslot://view/',
    'farmslot://run/',
    'farmslot://slot/..',
    'farmslot://slot/%2e%2e',
    'farmslot://run/bad%2Fid',
    'farmslot://view/#run/bad%ZZ',
    'farmslot://run//r1',
    // Malformed historical pins or recipe artifacts fail closed rather than silently dropping the pin.
    'farmslot://view/#run/run-1?snapshotBundle=not-a-digest',
    'farmslot://view/#run/run-1?snapshotDecision=../bad',
    'farmslot://view/#runs?run=../bad',
    'farmslot://view/#slot/macpro-1?recipeArtifact=../secret.txt',
  ]) {
    const resolved = resolveClipLink(unsupportedHref);
    assert.equal(resolved?.kind, 'unsupported-deeplink', unsupportedHref);
    if (resolved?.kind === 'unsupported-deeplink') {
      assert.equal(resolved.message, UNSUPPORTED_FARMSLOT_LINK_MESSAGE, unsupportedHref);
    }
    assert.equal(resolveActionableClipLink(unsupportedHref), undefined, unsupportedHref);
  }
  assert.equal(resolveClipLink('farmslot:////run/r1'), undefined);
});

test('openResolvedClipLink bounds large drafts cheaply during render, queues Co-Pilot and native drafts safely on tap, and never opens unsupported links externally', async () => {
  clearCompanionCopilotDrafts();
  clearCompanionCopilotDraft();
  const pushed: Href[] = [];
  const external: string[] = [];
  const workspaceKey = companionCopilotWorkspaceKey({
    profileId: 'p1',
    gatewayUrl: 'ws://127.0.0.1:7801/ws',
    principalId: 'arthur',
    authorityEpoch: 3,
  });

  // Large punctuation-heavy draft stays bounded during render and caps/sanitizes on tap.
  const hugeDraftUrl = `farmslot://copilot?draft=${encodeURIComponent(`token=a,`.repeat(7500))}`;
  const before = process.cpuUsage();
  const hugeResolved = resolveClipLink(hugeDraftUrl);
  const used = process.cpuUsage(before);
  const elapsedCpuMs = (used.user + used.system) / 1000;
  assert.equal(hugeResolved?.kind, 'in-app');
  assert.ok(elapsedCpuMs < 50, `huge draft resolution took ${elapsedCpuMs.toFixed(1)} ms`);

  const draftResult = await openResolvedClipLink(
    'farmslot://copilot?draft=Check%20run-9%20with%20token=sk-secret1234567890!',
    {
      pushRoute: (href) => pushed.push(href),
      openExternal: async (href) => {
        external.push(href);
      },
      workspaceKey,
      authorityEpoch: 3,
    },
  );
  assert.deepEqual(draftResult, { ok: true });
  assert.equal(external.length, 0);
  assert.equal(pushed.length, 1);
  const route = pushed[0];
  assert.ok(typeof route === 'object' && route !== null && 'pathname' in route);
  assert.equal(route.pathname, '/(tabs)/copilot');
  const handoffId = typeof route.params?.handoffId === 'string' ? route.params.handoffId : '';
  assert.ok(handoffId);
  const consumed = consumeCompanionCopilotDraft(handoffId, workspaceKey);
  assert.equal(consumed, 'Check run-9 with token=[REDACTED]');

  // Tap on huge draft still caps cleanly to MAX_COMPANION_COPILOT_DRAFT_LENGTH.
  const hugeOpenResult = await openResolvedClipLink(hugeDraftUrl, {
    pushRoute: (href) => pushed.push(href),
    openExternal: async (href) => {
      external.push(href);
    },
    workspaceKey,
    authorityEpoch: 3,
  });
  assert.deepEqual(hugeOpenResult, { ok: true });
  const hugeRoute = pushed[1];
  assert.ok(typeof hugeRoute === 'object' && hugeRoute !== null && 'pathname' in hugeRoute);
  const hugeHandoffId =
    typeof hugeRoute.params?.handoffId === 'string' ? hugeRoute.params.handoffId : '';
  const hugeConsumed = consumeCompanionCopilotDraft(hugeHandoffId, workspaceKey);
  assert.ok(hugeConsumed && hugeConsumed.length <= MAX_COMPANION_COPILOT_DRAFT_LENGTH);

  // Native draft is handed off out-of-band bound to sess-9 (refused by any other session).
  const nativeDraftWrongSession = await openResolvedClipLink(
    'farmslot://native?sessionId=sess-9&executionNodeId=local&draft=Inspect%20diff!',
    {
      pushRoute: (href) => pushed.push(href),
      openExternal: async (href) => {
        external.push(href);
      },
      workspaceKey,
      authorityEpoch: 3,
    },
  );
  assert.deepEqual(nativeDraftWrongSession, { ok: true });
  assert.equal(takeCompanionCopilotDraftEntry('3', 'sess-other'), undefined);

  const nativeDraftResult = await openResolvedClipLink(
    'farmslot://native?sessionId=sess-9&executionNodeId=local&draft=Inspect%20diff!',
    {
      pushRoute: (href) => pushed.push(href),
      openExternal: async (href) => {
        external.push(href);
      },
      workspaceKey,
      authorityEpoch: 3,
    },
  );
  assert.deepEqual(nativeDraftResult, { ok: true });
  assert.deepEqual(pushed[3], {
    pathname: '/native',
    params: { sessionId: 'sess-9', executionNodeId: 'local' },
  });
  assert.deepEqual(takeCompanionCopilotDraftEntry('3', 'sess-9'), {
    text: 'Inspect diff!',
    preserveExisting: true,
  });

  const unsupportedResult = await openResolvedClipLink('farmslot://unknown/screen', {
    pushRoute: (href) => pushed.push(href),
    openExternal: async (href) => {
      external.push(href);
    },
    workspaceKey,
    authorityEpoch: 3,
  });
  assert.deepEqual(unsupportedResult, { ok: false, error: UNSUPPORTED_FARMSLOT_LINK_MESSAGE });
  assert.equal(external.length, 0);
  assert.equal(pushed.length, 4);

  const nonLinkResult = await openResolvedClipLink('plain text', {
    pushRoute: (href) => pushed.push(href),
    openExternal: async (href) => {
      external.push(href);
    },
    workspaceKey,
    authorityEpoch: 3,
  });
  assert.deepEqual(nonLinkResult, { ok: false, error: NOT_A_WEB_LINK_MESSAGE });

  const externalResult = await openResolvedClipLink('https://play.google.com/store', {
    pushRoute: (href) => pushed.push(href),
    openExternal: async (href) => {
      external.push(href);
    },
    workspaceKey,
    authorityEpoch: 3,
  });
  assert.deepEqual(externalResult, { ok: true });
  assert.deepEqual(external, ['https://play.google.com/store']);
});

test('recognizes both /drops/* and backwards-compatible /clips/* and /clipboard routes', async () => {
  const { extractDropKeyFromUrl, resolveDropLink } = await import('./clip-link');

  for (const href of [
    'farmslot://drops',
    'farmslot://clips',
    'farmslot://clipboard',
    'farmslot://view/#drops',
    'farmslot://view/#clipboard',
  ]) {
    const resolved = resolveDropLink(href);
    assert.equal(resolved?.kind, 'in-app', href);
    if (resolved?.kind === 'in-app') {
      assert.deepEqual(resolved.target, { kind: 'route', route: '/drops' });
      assert.equal(resolved.subtitle, 'Farmslot · Drops');
    }
  }

  for (const href of [
    'farmslot://drops/farm-board',
    'farmslot://clips/farm-board',
    'farmslot://view/#drops/farm-board',
    'farmslot://view/#clips/farm-board',
  ]) {
    const resolved = resolveDropLink(href);
    assert.equal(resolved?.kind, 'in-app', href);
    if (resolved?.kind === 'in-app') {
      assert.deepEqual(resolved.target, {
        kind: 'route',
        route: { pathname: '/drops', params: { drop: 'farm-board' } },
      });
      assert.equal(resolved.subtitle, 'Farmslot · Drop farm-board');
    }
  }

  assert.equal(extractDropKeyFromUrl('https://farm.example.test/drops/ops-board'), 'ops-board');
  assert.equal(extractDropKeyFromUrl('https://farm.example.test/clips/ops-board'), 'ops-board');
  assert.equal(extractDropKeyFromUrl('farmslot://drops/ops-board'), 'ops-board');
  assert.equal(extractDropKeyFromUrl('farmslot://clips/ops-board'), 'ops-board');
  assert.equal(extractDropKeyFromUrl('https://farm.example.test/drops/../secret'), undefined);
});

test('drop views and same-gateway viewer URLs open the selected drop in the app', () => {
  const gateway = 'wss://farm.test:7801/ws';
  for (const href of [
    'https://farm.test:7801/drops/board',
    'https://farm.test:7801/clips/board',
    'farmslot://view/#drops?drop=board',
  ]) {
    const link = resolveClipLink(href, gateway);
    assert.ok(link?.kind === 'in-app');
    assert.deepEqual(link.target, {
      kind: 'route',
      route: { pathname: '/drops', params: { drop: 'board' } },
    });
  }
  for (const href of [
    'https://farm.test/drops/board',
    'http://farm.test:7801/drops/board',
    'https://other.test:7801/drops/board',
    'https://farm.test:7801/drops/a%2Fb',
  ])
    assert.equal(resolveClipLink(href, gateway)?.kind, 'external');
});
