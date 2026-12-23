import assert from 'node:assert/strict';
import test, { mock } from 'node:test';

import React, { type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import type { UniversalImageTarget } from '../lib/universal-visual-feedback';

interface PrimitiveProps {
  children?: ReactNode;
  testID?: string;
  disabled?: boolean;
  onPress?: () => void;
}

const pressHandlers = new Map<string, () => void>();

function primitive(tag: string) {
  return ({ children, testID, disabled, onPress }: PrimitiveProps) => {
    if (testID && onPress && !disabled) pressHandlers.set(testID, onPress);
    return React.createElement(tag, { 'data-testid': testID, disabled }, children);
  };
}

mock.module('react-native', {
  namedExports: {
    Image: () => React.createElement('img'),
    Linking: { openURL: async () => undefined },
    Pressable: primitive('button'),
    ScrollView: primitive('div'),
    StyleSheet: { create: (styles: unknown) => styles },
    Text: primitive('span'),
    useWindowDimensions: () => ({ width: 390, height: 844 }),
    View: primitive('div'),
  },
});

mock.module('./ArtifactImage', {
  namedExports: {
    ArtifactImage: () => React.createElement('img', { 'data-testid': 'artifact-image' }),
  },
});

mock.module('./BeforeAfterPreview', {
  namedExports: {
    BeforeAfterPreview: () => React.createElement('div', { 'data-testid': 'before-after-preview' }),
    CompareMedia: () => React.createElement('div', { 'data-testid': 'compare-media' }),
  },
});

mock.module('./EvidenceComparisonRow', {
  namedExports: { EvidenceComparisonRow: () => null },
});

mock.module('./EvidenceFallbackStrip', {
  namedExports: { EvidenceFallbackStrip: () => null },
});

mock.module('./EvidenceAcStoryStrip', {
  namedExports: { EvidenceAcStoryStrip: () => null },
});

mock.module('./EvidenceReviewSkeleton', {
  namedExports: { EvidenceReviewSkeleton: () => null },
});

mock.module('./Skeleton', {
  namedExports: { SkeletonError: () => null },
});

mock.module('./VisualClaimJudgment', {
  namedExports: { VisualClaimJudgment: () => null },
});

mock.module('./view-state', {
  namedExports: {
    useViewChoice: (field: { defaultValue?: unknown }) => [field?.defaultValue ?? 'all', () => {}],
    useViewToggle: () => [true, () => {}],
  },
});

test('EvidenceReviewWorkspace exposes Annotate only on image artifacts and forwards target metadata', async () => {
  pressHandlers.clear();
  const annotated: UniversalImageTarget[] = [];
  const { EvidenceReviewWorkspace } = await import('./EvidenceReviewWorkspace');

  const markup = renderToStaticMarkup(
    React.createElement(EvidenceReviewWorkspace, {
      runId: 'run-42',
      gatewayUrl: 'ws://gateway.test:8809/ws',
      artifacts: [
        {
          path: 'artifacts/after-home.png',
          purpose: 'screenshot',
          label: 'Home after',
          recipeRunId: 'recipe-run-9',
          bundleDigest: 'sha256:bundle-1',
          sha256: 'abc123',
        },
        {
          path: 'artifacts/review.md',
          purpose: 'report',
          label: 'Review report',
        },
      ],
      pairs: [
        {
          stem: 'home',
          before: {
            path: 'artifacts/before-home.png',
            purpose: 'screenshot',
            url: 'http://gateway.test:8809/api/runs/run-42/artifacts/before-home.png',
            sha256: 'sha-before',
          },
          after: {
            path: 'artifacts/after-home.png',
            purpose: 'screenshot',
            url: 'http://gateway.test:8809/api/runs/run-42/artifacts/after-home.png',
            sha256: 'sha-after',
          },
        },
      ],
      authHeaders: { Authorization: 'Bearer tok' },
      onOpenVisual: () => undefined,
      onOpenDocument: () => undefined,
      onAnnotateVisual: (target) => annotated.push(target),
    }),
  );

  // Image raw artifact gets Annotate; markdown report does not
  assert.match(markup, /data-testid="companion-evidence-annotate-artifacts\/after-home\.png"/);
  assert.doesNotMatch(markup, /data-testid="companion-evidence-annotate-artifacts\/review\.md"/);
  // Before/after image pair gets Annotate before & Annotate after
  assert.match(
    markup,
    /data-testid="companion-evidence-annotate-pair-before-artifacts\/before-home\.png"/,
  );
  assert.match(
    markup,
    /data-testid="companion-evidence-annotate-pair-after-artifacts\/after-home\.png"/,
  );

  pressHandlers.get('companion-evidence-annotate-artifacts/after-home.png')?.();
  pressHandlers.get('companion-evidence-annotate-pair-after-artifacts/after-home.png')?.();

  assert.equal(annotated.length, 2);
  assert.equal(annotated[0]!.artifactPath, 'artifacts/after-home.png');
  assert.equal(annotated[0]!.runId, 'run-42');
  assert.equal(annotated[0]!.recipeRunId, 'recipe-run-9');
  assert.equal(annotated[0]!.bundleDigest, 'sha256:bundle-1');
  assert.equal(annotated[0]!.sha256, 'abc123');
  assert.deepEqual(annotated[0]!.headers, { Authorization: 'Bearer tok' });
  assert.equal(annotated[1]!.label, 'After · after-home.png');
  assert.equal(annotated[1]!.sha256, 'sha-after');
});
