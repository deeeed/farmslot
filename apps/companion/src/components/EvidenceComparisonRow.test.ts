import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test, { mock } from 'node:test';

import React, { type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import {
  createEvidenceReviewModel,
  type EvidenceReviewComparisonMedia,
  type EvidenceReviewComparisonViewRow,
  type EvidenceReviewModel,
} from '@farmslot/adapter-sdk/evidence';
import type { RecordedEvidencePackageInput } from '@farmslot/protocol';

import type { UniversalImageTarget } from '../lib/universal-visual-feedback';

const pressHandlers = new Map<string, () => void>();

function primitive(tag: string) {
  return ({
    children,
    testID,
    onPress,
  }: {
    children?: ReactNode;
    testID?: string;
    onPress?: () => void;
  }) => {
    if (testID && onPress) pressHandlers.set(testID, onPress);
    return React.createElement(tag, { 'data-testid': testID }, children);
  };
}

mock.module('react-native', {
  namedExports: {
    ActivityIndicator: primitive('i'),
    Image: primitive('img'),
    Linking: { openURL: async () => undefined },
    Pressable: primitive('button'),
    ScrollView: primitive('div'),
    StyleSheet: { create: (styles: unknown) => styles },
    Text: primitive('span'),
    TextInput: primitive('input'),
    useColorScheme: () => 'dark',
    useWindowDimensions: () => ({ width: 390, height: 844 }),
    View: primitive('div'),
  },
});
mock.module('expo-router', { namedExports: { useLocalSearchParams: () => ({}) } });
mock.module('./CompareMedia', {
  namedExports: {
    CompareMedia: ({ artifact }: { artifact: { path: string } }) =>
      React.createElement('figure', { 'data-media': artifact.path }),
  },
});
mock.module('./BeforeAfterPreview', {
  namedExports: {
    BeforeAfterPreview: ({
      pair,
    }: {
      pair: Record<'before' | 'after', { artifactPath: string }>;
    }) =>
      React.createElement('section', {
        'data-pair': `${pair.before.artifactPath}|${pair.after.artifactPath}`,
      }),
  },
});
mock.module('./EvidenceInlineClipPreview', {
  namedExports: {
    EvidenceInlineClipPreview: ({ claimId }: { claimId: string }) =>
      React.createElement('section', { 'data-inline-clip': claimId }),
  },
});
for (const [path, name] of [
  ['./ArtifactImage', 'ArtifactImage'],
  ['./EvidenceAcStoryStrip', 'EvidenceAcStoryStrip'],
  ['./EvidenceReviewSkeleton', 'EvidenceReviewSkeleton'],
  ['./Skeleton', 'SkeletonError'],
] as const)
  mock.module(path, { namedExports: { [name]: () => null } });
mock.module('./view-state', {
  namedExports: {
    useViewChoice: (field: { defaultValue?: unknown }) => [field?.defaultValue ?? 'all', () => {}],
    useViewToggle: () => [false, () => {}],
  },
});

function visualPackage(): RecordedEvidencePackageInput {
  const fixture: { input: RecordedEvidencePackageInput } = JSON.parse(
    readFileSync(
      new URL(
        '../../../../packages/recipe-runner/test/fixtures/visual-review-package.json',
        import.meta.url,
      ),
      'utf8',
    ),
  );
  return fixture.input;
}

function image(name: string): EvidenceReviewComparisonMedia {
  return {
    path: name,
    artifactPath: name,
    originalPath: name,
    identity: name,
    name,
    mediaType: 'image',
    clips: [],
    timing: 'untimed',
    eligible: true,
  };
}

async function workspace(model: EvidenceReviewModel, opened: string[] = []): Promise<string> {
  const { EvidenceReviewWorkspace } = await import('./EvidenceReviewWorkspace');
  return renderToStaticMarkup(
    React.createElement(EvidenceReviewWorkspace, {
      runId: 'run-42',
      gatewayUrl: 'ws://gateway.test:8809/ws',
      artifacts: [],
      pairs: [],
      evidenceModel: model,
      onOpenRecordedEvidence: (_model: EvidenceReviewModel, path: string) => opened.push(path),
      onOpenVisual: () => undefined,
      onOpenDocument: () => undefined,
    }),
  );
}

async function card(
  sides: Partial<EvidenceReviewComparisonViewRow>,
  onAnnotateVisual?: (target: UniversalImageTarget) => void,
): Promise<string> {
  const { EvidenceComparisonRow } = await import('./EvidenceComparisonRow');
  const model = createEvidenceReviewModel({ criteria: [{ id: 'AC-1', text: 'It fits.' }] });
  return renderToStaticMarkup(
    React.createElement(EvidenceComparisonRow, {
      row: { ...model.comparisonView.rows[0]!, ...sides },
      evidenceModel: model,
      runId: 'run-42',
      active: false,
      artifactMetaByPath: new Map([
        ['after.png', { path: 'after.png', purpose: 'evidence', sha256: 'sha-after' }],
      ]),
      artifactUrl: (path: string) => path,
      open: () => undefined,
      activeInlineKey: null,
      onInlineClip: () => undefined,
      onChanged: () => undefined,
      onRowLayout: () => undefined,
      onAnnotateVisual,
    }),
  );
}

test('criteria without media are compact rows that keep a pending judgment', async () => {
  const markup = await workspace(createEvidenceReviewModel({ ledger: visualPackage().claims }));
  assert.match(markup, /companion-evidence-row-check-1-compact/);
  assert.match(markup, /Looks right/);
  assert.doesNotMatch(markup, /No qualified|>Before<|>After<|companion-evidence-fallback-media/);
  const judged = await workspace(
    createEvidenceReviewModel({ criteria: [{ id: 'AC-1', text: 'One config file.' }] }),
  );
  assert.match(judged, /companion-evidence-row-AC-1-compact/);
  assert.doesNotMatch(judged, /Looks right/, 'nothing is left to judge');
});

test('only a full pair renders the comparison; one side renders alone', async () => {
  const [before, after] = [image('before.png'), image('after.png')];
  const pair = await card({
    before: [before],
    after: [after],
    selectedBefore: before,
    selectedAfter: after,
  });
  assert.match(pair, /companion-evidence-row-AC-1-pair/);
  assert.match(pair, /data-pair="before\.png\|after\.png"/);

  const single = await card({ after: [after], selectedAfter: after });
  assert.match(single, /companion-evidence-row-AC-1-proof/);
  assert.match(single, /data-media="after\.png"/);
  assert.doesNotMatch(single, /data-pair|>Before<|No qualified/);

  assert.match(
    await card({ before: [before], selectedBefore: before }),
    /No qualified After capture/,
  );
});

test('a proof card holds the clip and the still the criterion names', async () => {
  const model = createEvidenceReviewModel({ package: visualPackage() });
  const markup = await workspace(model);
  for (const { claim } of model.comparisonView.rows) {
    assert.match(markup, new RegExp(`companion-evidence-row-${claim.id}-proof`));
    assert.match(markup, new RegExp(`data-inline-clip="${claim.id}"`));
  }
  assert.equal(markup.match(/data-media="stills\/1\.png"/g)?.length, model.claims.length);
  assert.doesNotMatch(markup, /companion-evidence-fallback-media/);
});

test('unlinked media shows as thumbnails that open, with the rest one tap away', async () => {
  const model = createEvidenceReviewModel({
    criteria: [{ id: 'AC-1', text: 'It fits.' }],
    artifacts: Array.from({ length: 9 }, (_, index) => ({
      path: `artifacts/shot-${index}.png`,
      purpose: 'screenshot',
    })),
  });
  const opened: string[] = [];
  const markup = await workspace(model, opened);
  assert.match(markup, /companion-evidence-fallback-media/);
  assert.equal(markup.match(/data-media=/g)?.length, 6);
  assert.match(markup.replaceAll('<!-- -->', ''), /\+3 more/);
  pressHandlers.get('companion-fallback-media-artifacts/shot-2.png')?.();
  assert.deepEqual(opened, ['artifacts/shot-2.png']);
  pressHandlers.get('companion-fallback-more')?.();
  assert.equal(model.comparisonFilter, 'unassigned');
});

test('captures in a pair and alone annotate with their own source', async () => {
  const [before, after] = [image('before.png'), image('after.png')];
  const targets: UniversalImageTarget[] = [];
  const annotate = (target: UniversalImageTarget) => void targets.push(target);
  for (const sides of [
    { before: [before], after: [after], selectedBefore: before, selectedAfter: after },
    { after: [after], selectedAfter: after },
  ]) {
    pressHandlers.clear();
    await card(sides, annotate);
    pressHandlers.get('companion-evidence-annotate-AC-1-after')?.();
  }
  assert.deepEqual(
    targets.map(({ artifactPath, label, runId, sha256 }) => ({
      artifactPath,
      label,
      runId,
      sha256,
    })),
    Array.from({ length: 2 }, () => ({
      artifactPath: 'after.png',
      label: 'AC-1 · After',
      runId: 'run-42',
      sha256: 'sha-after',
    })),
  );
});

test('a proof capture keeps its own video moment', async () => {
  const clip = { momentMs: 4000, startMs: 3000, endMs: 5000, videoPath: 'video.mp4' };
  const model = createEvidenceReviewModel({ package: visualPackage() });
  const [recorded] = model.comparisonView.rows.flatMap((row) => row.claim.clips);
  assert.ok(recorded);
  const markup = await card({
    proof: [{ ...image('result.png'), clips: [{ ...recorded, ...clip }] }],
  });
  assert.match(markup, /Video [^<]*· result\.png/);
});
