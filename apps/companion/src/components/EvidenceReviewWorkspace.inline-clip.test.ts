import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test, { mock } from 'node:test';

import React, { type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { createEvidenceReviewModel } from '@farmslot/adapter-sdk/evidence';
import type { RecordedEvidencePackageInput } from '@farmslot/protocol';

interface PrimitiveProps {
  children?: ReactNode;
  testID?: string;
  onPress?: () => void;
}

const pressHandlers = new Map<string, () => void>();

function primitive(tag: string) {
  return ({ children, testID, onPress }: PrimitiveProps) => {
    if (testID && onPress) pressHandlers.set(testID, onPress);
    return React.createElement(tag, { 'data-testid': testID }, children);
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

const inlineClips: Array<{ claimId: string; active: boolean; uri: string }> = [];
mock.module('./EvidenceInlineClipPreview', {
  namedExports: {
    EvidenceInlineClipPreview: (props: {
      claimId: string;
      active: boolean;
      uri: string;
      onActivate(): void;
    }) => {
      inlineClips.push({ claimId: props.claimId, active: props.active, uri: props.uri });
      pressHandlers.set(`inline-${props.claimId}`, props.onActivate);
      return React.createElement('section', {
        'data-inline-clip': props.claimId,
        'data-active': String(props.active),
      });
    },
  },
});

for (const [path, name] of [
  ['./ArtifactImage', 'ArtifactImage'],
  ['./CompareMedia', 'CompareMedia'],
  ['./EvidenceAcStoryStrip', 'EvidenceAcStoryStrip'],
  ['./EvidenceReviewSkeleton', 'EvidenceReviewSkeleton'],
  ['./Skeleton', 'SkeletonError'],
  ['./VisualClaimJudgment', 'VisualClaimJudgment'],
] as const)
  mock.module(path, { namedExports: { [name]: () => null } });

mock.module('./BeforeAfterPreview', {
  namedExports: { BeforeAfterPreview: () => null },
});

mock.module('./view-state', {
  namedExports: {
    useViewChoice: (field: { defaultValue?: unknown }) => [field?.defaultValue ?? 'all', () => {}],
    useViewToggle: () => [true, () => {}],
  },
});

function fixtureModel() {
  const fixture: { input: RecordedEvidencePackageInput } = JSON.parse(
    readFileSync(
      new URL(
        '../../../../packages/recipe-runner/test/fixtures/visual-review-package.json',
        import.meta.url,
      ),
      'utf8',
    ),
  );
  const pkg = fixture.input;
  assert.ok(pkg.claims);
  for (const claim of pkg.claims.criteria) claim.text = `${claim.id}: ${claim.text}`;
  return createEvidenceReviewModel({ package: pkg });
}

test('clip-backed AC cards preview their sub-clip without empty slots or a repeated AC id', async () => {
  inlineClips.length = 0;
  const { EvidenceReviewWorkspace } = await import('./EvidenceReviewWorkspace');
  const model = fixtureModel();
  const clipBacked = model.comparisonView.rows.filter(
    (row) => !row.selectedBefore && !row.selectedAfter && (row.primaryClip ?? row.claim.clips[0]),
  );
  assert.ok(clipBacked.length > 0, 'fixture has clip-backed AC rows');
  const markup = renderToStaticMarkup(
    React.createElement(EvidenceReviewWorkspace, {
      runId: 'run-42',
      gatewayUrl: 'ws://gateway.test:8809/ws',
      artifacts: [],
      pairs: [],
      evidenceModel: model,
      onOpenVisual: () => undefined,
      onOpenDocument: () => undefined,
    }),
  );
  for (const row of clipBacked) {
    assert.match(markup, new RegExp(`data-inline-clip="${row.claim.id}"`));
    assert.ok(!markup.includes(`${row.claim.id}: ${row.claim.id}:`), `${row.claim.id} heading`);
  }
  assert.ok(!markup.includes('No qualified'), 'empty Before/After slots are hidden');
  assert.equal(inlineClips.length, clipBacked.length);
  assert.ok(inlineClips.every((clip) => clip.uri.includes('runId=run-42&path=video.mp4')));
  // Nothing has been tapped or focused yet: no card holds a decoder.
  assert.equal(inlineClips.filter((clip) => clip.active).length, 0);
});
