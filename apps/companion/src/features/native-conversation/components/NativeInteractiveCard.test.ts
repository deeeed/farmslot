import assert from 'node:assert/strict';
import test, { mock } from 'node:test';

import React, { type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import type {
  InteractiveCardTarget,
  InteractiveChoiceCard,
  InteractiveConfirmCard,
  InteractiveDiffCard,
  InteractiveDispatchCard,
  InteractiveMediaCard,
  InteractiveMediaItem,
  InteractiveNavigateCard,
  InteractiveReviewGateCard,
  InteractiveVisualCard,
} from '@farmslot/protocol';
import { createReviewDispatchCatalog } from '@farmslot/review-dispatch';

const pressHandlers = new Map<string, () => void>();
const imageLoadHandlers = new Map<string, () => void>();
const imageErrorHandlers = new Map<string, () => void>();
const imageReadFailureHandlers = new Map<string, (reason: 'mismatch' | 'unavailable') => void>();

interface PrimitiveProps {
  children?: ReactNode;
  testID?: string;
  value?: string;
  placeholder?: string;
  accessibilityElementsHidden?: boolean;
  onPress?: () => void;
}

function primitive(tag: string) {
  return ({
    children,
    testID,
    value,
    placeholder,
    accessibilityElementsHidden: hidden,
    onPress,
  }: PrimitiveProps) => {
    if (testID && onPress) pressHandlers.set(testID, onPress);
    return React.createElement(
      tag,
      {
        'data-testid': testID,
        ...(value !== undefined ? { defaultValue: value } : {}),
        ...(placeholder !== undefined ? { placeholder } : {}),
        ...(hidden !== undefined ? { 'data-hidden': String(hidden) } : {}),
      },
      children,
    );
  };
}

mock.module('react-native', {
  namedExports: {
    Modal: primitive('div'),
    Pressable: primitive('button'),
    ScrollView: primitive('div'),
    StyleSheet: {
      create: (styles: unknown) => styles,
      absoluteFillObject: { position: 'absolute', left: 0, right: 0, top: 0, bottom: 0 },
    },
    Text: primitive('span'),
    TextInput: primitive('input'),
    View: primitive('div'),
  },
});
mock.module('react-native-webview', {
  namedExports: {
    WebView: ({ testID }: { testID?: string }) =>
      React.createElement('div', { 'data-testid': testID ?? 'mock-webview' }),
  },
});
mock.module('../../../components/ArtifactImage', {
  namedExports: {
    ArtifactImage: ({
      uri,
      artifact,
      onLoad,
      onError,
      onReadFailure,
    }: {
      uri: string;
      artifact: { path: string };
      onLoad?: () => void;
      onError?: () => void;
      onReadFailure?: (reason: 'mismatch' | 'unavailable') => void;
    }) => {
      if (onLoad) imageLoadHandlers.set(artifact.path, onLoad);
      if (onError) imageErrorHandlers.set(artifact.path, onError);
      if (onReadFailure) imageReadFailureHandlers.set(artifact.path, onReadFailure);
      return React.createElement('img', { src: uri, alt: artifact.path });
    },
  },
});
// Its own test covers it, with the gateway record it reads.
mock.module('./ClientSettingCard', { namedExports: { ClientSettingCard: primitive('div') } });
mock.module('../../review-dispatch/ReviewDispatchPicker', {
  namedExports: {
    ReviewDispatchPicker: ({
      model,
      testID,
    }: {
      model: { selection?: { runner?: string; model?: string | null; effort?: string | null } };
      testID?: string;
    }) =>
      React.createElement(
        'div',
        { 'data-testid': testID ?? 'mock-dispatch-picker' },
        `${model.selection?.runner ?? ''}/${model.selection?.model ?? ''}/${model.selection?.effort ?? ''}`,
      ),
  },
});

async function loadNativeInteractiveCard() {
  const { NativeInteractiveCard } = await import('./NativeInteractiveCard');
  const { buildCompanionMediaArtifactUrl } = await import('./companion-media-artifact-url');
  return { buildCompanionMediaArtifactUrl, NativeInteractiveCard };
}

test('renders open choice card with options, recommended pill, custom input, and dismiss button', async () => {
  const { NativeInteractiveCard } = await loadNativeInteractiveCard();
  const card: InteractiveChoiceCard = {
    kind: 'choice',
    title: 'Choose deploy track',
    detail: 'Pick one option before continuing.',
    submitLabel: 'Confirm track',
    questions: [
      {
        id: 'track',
        prompt: 'Track',
        options: [
          {
            label: 'Canary',
            description: 'Validate on macpro first',
            recommended: true,
            badge: 'Safe',
          },
          { label: 'Fleet', description: 'Roll out everywhere' },
        ],
      },
    ],
  };

  const markup = renderToStaticMarkup(
    React.createElement(NativeInteractiveCard, {
      card,
      cardKey: '1:0',
      disabled: false,
    }),
  );

  assert.match(markup, /companion-interactive-card-1:0/);
  assert.match(markup, /Choose deploy track/);
  assert.match(markup, /Canary/);
  assert.match(markup, /Recommended/);
  assert.match(markup, /Safe/);
  assert.match(markup, /Confirm track/);
  assert.match(markup, /Dismiss/);
  assert.match(markup, /companion-interactive-custom-1:0-0/);
});

test('choice card says which answers still block submit unless the session itself is disabled', async () => {
  const { NativeInteractiveCard } = await loadNativeInteractiveCard();
  const questions = ['q1', 'q2'].map((id) => ({ id, prompt: id, options: [{ label: 'Yes' }] }));
  const render = (count: number, disabled: boolean) =>
    renderToStaticMarkup(
      React.createElement(NativeInteractiveCard, {
        card: { kind: 'choice', title: 'Plan', questions: questions.slice(0, count) },
        cardKey: '1:0',
        disabled,
      }),
    );

  assert.match(render(1, false), /Select an option or type a custom answer/);
  assert.match(render(2, false), /Answer 2 remaining questions/);
  // A disabled session hides the hint but keeps its space.
  assert.match(render(2, false), /data-hidden="false"[^>]*>Answer 2 remaining questions/);
  assert.match(render(2, true), /data-hidden="true"[^>]*>Answer 2 remaining questions/);
});

test('renders dispatch card pre-seeded with project, task, flow, and runner/model/effort picker', async () => {
  const { NativeInteractiveCard } = await loadNativeInteractiveCard();
  const card: InteractiveDispatchCard = {
    kind: 'dispatch',
    title: 'Dispatch PR review',
    project: 'farmslot-farm',
    task: 'PR #2658',
    flow: 'review-pr',
    runner: 'codex',
    model: 'gpt-5.4',
    effort: 'high',
  };

  const markup = renderToStaticMarkup(
    React.createElement(NativeInteractiveCard, {
      card,
      cardKey: '2:0',
      modelCatalog: createReviewDispatchCatalog(),
      discoverModels: false,
    }),
  );

  assert.match(markup, /Dispatch PR review/);
  assert.match(markup, /farmslot-farm/);
  assert.match(markup, /PR #2658/);
  assert.match(markup, /codex\/gpt-5\.4\/high/);
  assert.match(markup, /Confirm in chat/);
  assert.match(markup, /Dismiss/);
});

test('renders compact queued, submitted, dismissed, and replaced lifecycle receipts', async () => {
  const { NativeInteractiveCard } = await loadNativeInteractiveCard();
  const card: InteractiveChoiceCard = {
    kind: 'choice',
    title: 'Choose mode',
    questions: [{ id: 'm', prompt: 'Mode', options: [{ label: 'Fast' }] }],
  };

  const queued = renderToStaticMarkup(
    React.createElement(NativeInteractiveCard, {
      card,
      cardKey: '2b:0',
      receipt: { phase: 'queued', commandId: 'cmd-q', summary: 'Fast' },
    }),
  );
  assert.match(queued, /companion-interactive-card-queued-2b:0/);
  assert.match(queued, /QUEUED/);
  assert.match(queued, /Fast/);

  const submitted = renderToStaticMarkup(
    React.createElement(NativeInteractiveCard, {
      card,
      cardKey: '3:0',
      receipt: { phase: 'submitted', summary: 'Fast' },
    }),
  );
  assert.match(submitted, /companion-interactive-card-submitted-3:0/);
  assert.match(submitted, /SENT/);
  assert.match(submitted, /Fast/);

  const dismissed = renderToStaticMarkup(
    React.createElement(NativeInteractiveCard, {
      card,
      cardKey: '4:0',
      receipt: { phase: 'dismissed' },
    }),
  );
  assert.match(dismissed, /companion-interactive-card-dismissed-4:0/);
  assert.match(dismissed, /DISMISSED/);

  const replaced = renderToStaticMarkup(
    React.createElement(NativeInteractiveCard, {
      card,
      cardKey: '5:0',
      superseded: true,
    }),
  );
  assert.match(replaced, /companion-interactive-card-replaced-5:0/);
  assert.match(replaced, /REPLACED/);
  assert.match(replaced, /Superseded by a newer turn/);
});

test('renders navigate card with typed semantic links resolved for Companion', async () => {
  const { NativeInteractiveCard } = await loadNativeInteractiveCard();
  const card: InteractiveNavigateCard = {
    kind: 'navigate',
    title: 'Inspect run evidence',
    detail: 'Jump directly into the mobile evidence viewer.',
    links: [
      {
        label: 'Open run evidence',
        description: 'View recorded screenshots',
        target: { view: 'run', runId: 'run-2658', tab: 'evidence' },
      },
      {
        label: 'Open PR board',
        target: { view: 'pr', repo: 'deeeed/farmslot', number: 2658 },
      },
    ],
  };

  const markup = renderToStaticMarkup(
    React.createElement(NativeInteractiveCard, {
      card,
      cardKey: '6:0',
    }),
  );

  assert.match(markup, /NAVIGATE/);
  assert.match(markup, /Inspect run evidence/);
  assert.match(markup, /Open run evidence/);
  assert.match(markup, /Open PR board/);
  assert.match(markup, /companion-interactive-link-6:0-0/);
  assert.match(markup, /Dismiss/);
});

test('renders media card with pinned artifact URLs and opens tapped video item own run (not card openTarget)', async () => {
  const { buildCompanionMediaArtifactUrl, NativeInteractiveCard } =
    await loadNativeInteractiveCard();
  pressHandlers.clear();
  const digestA = 'a'.repeat(64);
  const digestB = 'b'.repeat(64);
  const shaB = 'f'.repeat(64);
  const card: InteractiveMediaCard = {
    kind: 'media',
    title: 'Captured visual proof',
    detail: 'Screenshots from iPhone 16 Pro simulator.',
    items: [
      {
        kind: 'image',
        label: 'After screenshot',
        caption: 'Fresh price banner hidden',
        runId: 'run-A',
        artifactPath: 'artifacts/after.png',
        bundleDigest: digestA,
        decisionId: 'dec-A',
      },
      {
        kind: 'video',
        label: 'Walkthrough clip',
        runId: 'run-B',
        artifactPath: 'artifacts/walkthrough.mp4',
        bundleDigest: digestB,
        decisionId: 'dec-B',
        sha256: shaB,
      },
    ],
    openTarget: { view: 'run', runId: 'run-A', tab: 'evidence' },
  };

  // Pinned media URL includes explicit task-relative recipeRunId=current-artifacts + bundleDigest + decisionId + sha256.
  const pinnedVideoUrl = buildCompanionMediaArtifactUrl('wss://gw.example:7777/ws', card.items[1]!);
  assert.match(pinnedVideoUrl, /recipeRunId=current-artifacts/);
  assert.match(pinnedVideoUrl, new RegExp(`bundleDigest=${digestB}`));
  assert.match(pinnedVideoUrl, /decisionId=dec-B/);
  assert.match(pinnedVideoUrl, new RegExp(`v=${shaB}`));

  // Unpinned media items still include recipeRunId=current-artifacts so task-relative paths never remap.
  const unpinnedUrl = buildCompanionMediaArtifactUrl('wss://gw.example:7777/ws', {
    kind: 'image',
    label: 'Unpinned shot',
    runId: 'run-A',
    artifactPath: 'artifacts/after.png',
  });
  assert.match(unpinnedUrl, /recipeRunId=current-artifacts/);

  const openedMedia: InteractiveMediaItem[] = [];
  const navigatedTargets: InteractiveCardTarget[] = [];
  const markup = renderToStaticMarkup(
    React.createElement(NativeInteractiveCard, {
      card,
      cardKey: '7:0',
      gatewayUrl: 'wss://gw.example:7777/ws',
      onOpenMediaItem: (item) => openedMedia.push(item),
      onNavigate: (target) => navigatedTargets.push(target),
    }),
  );

  assert.match(markup, /MEDIA/);
  assert.match(markup, /2 ITEMS/);
  assert.match(markup, /After screenshot/);
  assert.match(markup, /Walkthrough clip/);
  assert.match(markup, /https:\/\/gw\.example:7777\/api\/run-artifact\?runId=run-A/);
  assert.match(markup, /recipeRunId=current-artifacts/);
  assert.match(markup, new RegExp(`bundleDigest=${digestA}`));
  assert.match(markup, /decisionId=dec-A/);
  assert.match(markup, /companion-interactive-media-open-7:0/);
  assert.match(markup, /Open evidence/);
  // ArtifactImage wires onLoad (reconnect recovery), onError, and onReadFailure so failures recover automatically.
  assert.equal(typeof imageLoadHandlers.get('artifacts/after.png'), 'function');
  assert.equal(typeof imageErrorHandlers.get('artifacts/after.png'), 'function');
  assert.equal(typeof imageReadFailureHandlers.get('artifacts/after.png'), 'function');

  // Tapping the Run B video tile passes exact pinned snapshot metadata to onOpenMediaItem (NOT Run A's openTarget).
  pressHandlers.get('companion-interactive-media-item-7:0-1')?.();
  assert.equal(openedMedia.length, 1);
  assert.equal(openedMedia[0]?.runId, 'run-B');
  assert.equal(openedMedia[0]?.artifactPath, 'artifacts/walkthrough.mp4');
  assert.equal(openedMedia[0]?.bundleDigest, digestB);
  assert.equal(openedMedia[0]?.decisionId, 'dec-B');
  assert.equal(openedMedia[0]?.sha256, shaB);
  assert.equal(navigatedTargets.length, 0);

  // Without onOpenMediaItem, tapping the Run B video tile navigates to Run B's evidence (never Run A).
  pressHandlers.clear();
  renderToStaticMarkup(
    React.createElement(NativeInteractiveCard, {
      card,
      cardKey: '7b:0',
      gatewayUrl: 'wss://gw.example:7777/ws',
      onNavigate: (target) => navigatedTargets.push(target),
    }),
  );
  pressHandlers.get('companion-interactive-media-item-7b:0-1')?.();
  assert.deepEqual(navigatedTargets[0], { view: 'run', runId: 'run-B', tab: 'evidence' });

  // Card-level footer button still uses card.openTarget (Run A).
  pressHandlers.get('companion-interactive-media-open-7b:0')?.();
  assert.deepEqual(navigatedTargets[1], { view: 'run', runId: 'run-A', tab: 'evidence' });
});

test('renders diff card with summary stats, file rows, and Open full diff button', async () => {
  const { NativeInteractiveCard } = await loadNativeInteractiveCard();
  const card: InteractiveDiffCard = {
    kind: 'diff',
    title: 'Interactive cards v1.1 diff',
    summary: { filesChanged: 2, additions: 54, deletions: 8 },
    files: [
      {
        path: 'packages/protocol/src/interactive-cards.ts',
        additions: 44,
        deletions: 6,
        status: 'modified',
        snippet: '@@ -1,2 +1,3 @@\n+export interface InteractiveDiffCard {}',
      },
      {
        path: 'apps/companion/src/features/native-conversation/components/NativeInteractiveCard.tsx',
        additions: 10,
        deletions: 2,
        status: 'added',
      },
    ],
    openTarget: { view: 'run', runId: 'run-2658', tab: 'diff' },
  };

  const markup = renderToStaticMarkup(
    React.createElement(NativeInteractiveCard, {
      card,
      cardKey: '8:0',
    }),
  );

  assert.match(markup, /DIFF/);
  assert.match(markup, /2 files/);
  assert.match(markup, /\+54/);
  assert.match(markup, /-8/);
  assert.match(markup, /packages\/protocol\/src\/interactive-cards\.ts/);
  assert.match(markup, /companion-interactive-diff-open-8:0/);
  assert.match(markup, /Open full diff/);
});

test('renders review-gate card with cost pill, claim verdict chips, pinned thumbnails, and action buttons', async () => {
  const { NativeInteractiveCard } = await loadNativeInteractiveCard();
  const gateDigest = 'd'.repeat(64);
  const card: InteractiveReviewGateCard = {
    kind: 'review-gate',
    title: 'Human review gate — PR #2658',
    runId: 'run-2658',
    decisionId: 'dec-2658',
    bundleDigest: gateDigest,
    ticket: 'FS-73',
    costLabel: '$0.53',
    statusBadge: 'human-gating',
    claims: [
      { id: 'c1', label: 'Protocol tests green', verdict: 'proven' },
      { id: 'c2', label: 'Mobile visual check', verdict: 'awaiting-review' },
      { id: 'c3', label: 'No regression', verdict: 'failed' },
    ],
    media: [
      {
        kind: 'image',
        label: 'After proof',
        runId: 'run-2658',
        artifactPath: 'artifacts/after.png',
      },
    ],
    actions: [
      { id: 'approve', label: 'Approve', tone: 'primary' },
      { id: 'request-fix', label: 'Request fix', tone: 'danger' },
      { id: 'hold', label: 'Hold', tone: 'neutral' },
    ],
  };

  pressHandlers.clear();
  imageErrorHandlers.clear();
  const gateNavigated: InteractiveCardTarget[] = [];
  const markup = renderToStaticMarkup(
    React.createElement(NativeInteractiveCard, {
      card,
      cardKey: '9:0',
      gatewayUrl: 'wss://gw.example:7777/ws',
      onNavigate: (target) => gateNavigated.push(target),
    }),
  );

  assert.match(markup, /REVIEW GATE/);
  assert.match(markup, /\$0\.53/);
  assert.match(markup, /human-gating/);
  assert.match(markup, /Protocol tests green/);
  assert.match(markup, /Mobile visual check/);
  assert.match(markup, /recipeRunId=current-artifacts/);
  assert.match(markup, new RegExp(`bundleDigest=${gateDigest}`));
  assert.match(markup, /decisionId=dec-2658/);
  assert.match(markup, /companion-interactive-gate-action-9:0-approve/);
  assert.match(markup, /companion-interactive-gate-action-9:0-request-fix/);
  assert.match(markup, /companion-interactive-gate-action-9:0-hold/);
  assert.match(markup, /companion-interactive-gate-open-9:0/);

  // ArtifactImage receives both onError and onReadFailure so native image errors and SHA-256/read failures surface unavailable state.
  assert.equal(typeof imageErrorHandlers.get('artifacts/after.png'), 'function');
  assert.equal(typeof imageReadFailureHandlers.get('artifacts/after.png'), 'function');

  // Pressing Open evidence preserves the gate's decisionId and bundleDigest snapshot on navigation.
  pressHandlers.get('companion-interactive-gate-open-9:0')?.();
  assert.deepEqual(gateNavigated, [
    {
      view: 'run',
      runId: 'run-2658',
      tab: 'evidence',
      decisionId: 'dec-2658',
      bundleDigest: gateDigest,
    },
  ]);
});

test('renders confirm card with visibly distinct Confirm/Cancel verbs and sanitizes swapped labels', async () => {
  const { NativeInteractiveCard } = await loadNativeInteractiveCard();
  const card: InteractiveConfirmCard = {
    kind: 'confirm',
    title: 'Rebase worktree onto origin/main',
    detail: 'Rewrites local branch history.',
    severity: 'warning',
    steps: ['Fetch origin/main', 'Rebase branch cleanly'],
    confirmLabel: 'Proceed',
    cancelLabel: 'Abort',
    allowEdit: true,
  };

  const markup = renderToStaticMarkup(
    React.createElement(NativeInteractiveCard, {
      card,
      cardKey: '10:0',
    }),
  );

  assert.match(markup, /CONFIRM/);
  assert.match(markup, /WARNING/);
  assert.match(markup, /Fetch origin\/main/);
  assert.match(markup, /Rebase branch cleanly/);
  assert.match(markup, /companion-interactive-confirm-note-10:0/);
  assert.match(markup, /companion-interactive-confirm-accept-10:0/);
  assert.match(markup, /companion-interactive-confirm-cancel-10:0/);
  assert.match(markup, /Confirm · Proceed/);
  assert.match(markup, /Cancel · Abort/);

  // Swapped labels cannot disguise Confirm as Cancel.
  const swappedMarkup = renderToStaticMarkup(
    React.createElement(NativeInteractiveCard, {
      card: {
        kind: 'confirm',
        title: 'Swapped attempt',
        confirmLabel: 'Cancel',
        cancelLabel: 'Confirm',
      },
      cardKey: '10b:0',
    }),
  );
  assert.match(
    swappedMarkup,
    /companion-interactive-confirm-accept-10b:0[^>]*><span>Confirm<\/span>/,
  );
  assert.match(
    swappedMarkup,
    /companion-interactive-confirm-cancel-10b:0[^>]*><span>Cancel<\/span>/,
  );
});

test('renders visual card via NativeVisualCard, keeps visible when superseded/submitted, and collapses on dismiss', async () => {
  const { NativeInteractiveCard } = await loadNativeInteractiveCard();
  const card: InteractiveVisualCard = {
    version: 1,
    kind: 'visual',
    id: 'vis-1',
    title: 'Architecture Explainer',
    summary: 'Sandboxed SVG diagram.',
    html: '<div id="arch"><p>Node A -> Node B</p></div>',
    height: 320,
    annotatable: true,
  };

  const openMarkup = renderToStaticMarkup(
    React.createElement(NativeInteractiveCard, {
      card,
      cardKey: '11:0',
    }),
  );
  assert.match(openMarkup, /VISUAL/);
  assert.match(openMarkup, /Architecture Explainer/);
  assert.match(openMarkup, /companion-visual-webview-11:0/);

  // Stays viewable even when superseded by a later turn or after sending annotations.
  const supersededMarkup = renderToStaticMarkup(
    React.createElement(NativeInteractiveCard, {
      card,
      cardKey: '11:0',
      superseded: true,
      receipt: { phase: 'submitted', summary: '1 annotation' },
    }),
  );
  assert.match(supersededMarkup, /companion-visual-webview-11:0/);
  assert.match(supersededMarkup, /SENT · 1 annotation/);

  // Explicit dismissed receipt collapses to compact dismissed card.
  const dismissedMarkup = renderToStaticMarkup(
    React.createElement(NativeInteractiveCard, {
      card,
      cardKey: '11:0',
      receipt: { phase: 'dismissed' },
    }),
  );
  assert.match(dismissedMarkup, /DISMISSED/);
  assert.doesNotMatch(dismissedMarkup, /companion-visual-webview-11:0/);
});
