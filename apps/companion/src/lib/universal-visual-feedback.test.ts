import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { VisualReviewAnnotation } from '@farmslot/protocol';

import {
  appendVisualFeedbackToDraft,
  countUndescribedAnnotations,
  escapeMarkdownComment,
  escapeMarkdownInlineCode,
  formatAnnotationCoordinates,
  formatUniversalVisualFeedback,
  formatUniversalVisualFeedbackForWorker,
  hasUniversalVisualFeedback,
  isAnnotatorVoiceDictationAvailable,
  resolveAttachmentImageUri,
  toUniversalCaptureView,
  UNIVERSAL_CAPTURE_ID,
  UNIVERSAL_SURFACE_ID,
} from './universal-visual-feedback';

function point(
  id: string,
  x: number,
  y: number,
  body: string,
  color = '#5855ee',
): VisualReviewAnnotation {
  return {
    id,
    surfaceId: UNIVERSAL_SURFACE_ID,
    captureId: UNIVERSAL_CAPTURE_ID,
    shape: 'point',
    x,
    y,
    body,
    color,
  };
}

function area(
  id: string,
  x: number,
  y: number,
  width: number,
  height: number,
  body: string,
  color = '#e84a8a',
): VisualReviewAnnotation {
  return {
    id,
    surfaceId: UNIVERSAL_SURFACE_ID,
    captureId: UNIVERSAL_CAPTURE_ID,
    shape: 'area',
    x,
    y,
    width,
    height,
    body,
    color,
  };
}

test('formats normalized point and area coordinates with clamping', () => {
  assert.equal(formatAnnotationCoordinates(point('a1', 0.424, 0.186, 'CTA')), '(x=0.42, y=0.19)');
  assert.equal(
    formatAnnotationCoordinates(area('a2', 0.1, 0.25, 0.8, 0.15, 'Card')),
    '(x=0.10, y=0.25, w=0.80, h=0.15)',
  );
  assert.equal(formatAnnotationCoordinates(point('a3', -0.5, 1.8, 'Clamped')), '(x=0.00, y=1.00)');
  assert.equal(
    formatAnnotationCoordinates(area('a4', Number.NaN, 0.5, Number.POSITIVE_INFINITY, -1, 'Safe')),
    '(x=0.00, y=0.50, w=0.00, h=0.00)',
  );
});

test('empty-note guard returns empty string when neither overall note nor described pin exists', () => {
  assert.equal(hasUniversalVisualFeedback({ annotations: [], overallNote: '' }), false);
  assert.equal(
    formatUniversalVisualFeedback({
      label: 'screen.png',
      annotations: [],
      overallNote: '   \n\t ',
    }),
    '',
  );
  assert.equal(
    formatUniversalVisualFeedbackForWorker({
      label: 'screen.png',
      annotations: [point('a1', 0.5, 0.5, '   ')],
      overallNote: '',
    }),
    '',
  );
  assert.equal(
    countUndescribedAnnotations([point('a1', 0.2, 0.3, ''), point('a2', 0.4, 0.5, 'Fix gap')]),
    1,
  );
});

test('formats point, area, overall note, metadata, and skips blank annotations', () => {
  const markdown = formatUniversalVisualFeedback({
    label: 'Checkout mobile',
    artifactPath: 'artifacts/screenshots/checkout.png',
    runId: 'run-42',
    width: 390,
    height: 844,
    overallNote: 'Tighten vertical spacing above the fold.',
    annotations: [
      point('a1', 0.42, 0.18, 'Move primary CTA higher'),
      point('a2', 0.9, 0.9, '   '),
      area('a3', 0.1, 0.25, 0.8, 0.15, 'Reduce card padding to 12px'),
    ],
  });

  assert.equal(
    markdown,
    [
      '### Visual feedback: `Checkout mobile`',
      '- Artifact: `artifacts/screenshots/checkout.png` (run `run-42`)',
      '- Dimensions: 390×844',
      '',
      '**Overall note:** Tighten vertical spacing above the fold.',
      '',
      '**Annotations:**',
      '1. **Point** `(x=0.42, y=0.18)` — Move primary CTA higher',
      '2. **Area** `(x=0.10, y=0.25, w=0.80, h=0.15)` — Reduce card padding to 12px',
    ].join('\n'),
  );
});

test('preserves recipe attempt and bundle digest in markdown and worker messages', () => {
  const input = {
    label: 'After capture',
    artifactPath: 'artifacts/after.png',
    runId: 'run-42',
    recipeRunId: 'recipe-attempt-3',
    bundleDigest: 'sha256:deadbeef',
    overallNote: 'Tighten card border.',
    annotations: [],
  };
  const markdown = formatUniversalVisualFeedback(input);
  assert.ok(
    markdown.includes(
      '- Artifact: `artifacts/after.png` (run `run-42`, attempt `recipe-attempt-3`, bundle `sha256:deadbeef`)',
    ),
  );
  const worker = formatUniversalVisualFeedbackForWorker(input);
  assert.ok(
    worker.includes(
      'artifacts/after.png (run run-42, attempt recipe-attempt-3, bundle sha256:deadbeef)',
    ),
  );
});

test('supports overall note without any pins', () => {
  const markdown = formatUniversalVisualFeedback({
    artifactPath: 'screenshots/home.png',
    overallNote: 'Increase contrast on secondary labels.',
    annotations: [],
  });
  assert.equal(
    markdown,
    [
      '### Visual feedback: `home.png`',
      '- Artifact: `screenshots/home.png`',
      '',
      '**Overall note:** Increase contrast on secondary labels.',
    ].join('\n'),
  );
});

test('escapes inline code backticks, newlines, headings, fences, and continuation list items', () => {
  assert.equal(escapeMarkdownInlineCode('file`name\n#evil.png'), '``file`name #evil.png``');
  assert.equal(escapeMarkdownInlineCode('`wrapped`'), '`` `wrapped` ``');
  assert.equal(
    escapeMarkdownComment('# Heading\n```\ncode\n```\n---'),
    '\\# Heading\n\\`\\`\\`\ncode\n\\`\\`\\`\n\\---',
  );

  const markdown = formatUniversalVisualFeedback({
    label: 'shot`1\n## injected',
    artifactPath: 'dir/`bad`\npath.png',
    overallNote: 'First line\n# Not a heading\n---',
    annotations: [
      point('a1', 0.5, 0.5, 'Keep button centered\n- nested bullet\n> quoted\n```ts\nx\n```'),
    ],
  });

  assert.ok(markdown.startsWith('### Visual feedback: ``shot`1 ## injected``\n'));
  assert.ok(markdown.includes('- Artifact: ``dir/`bad` path.png``'));
  assert.ok(markdown.includes('\\# Not a heading'));
  assert.ok(markdown.includes('\\---'));
  assert.ok(
    markdown.includes(
      '1. **Point** `(x=0.50, y=0.50)` — Keep button centered\n   \\- nested bullet\n   \\> quoted\n   \\`\\`\\`ts',
    ),
  );
  assert.equal(markdown.includes('\n# Not a heading'), false);
});

test('formats single-line tmux-safe worker message with explicit non-approval preamble', () => {
  const message = formatUniversalVisualFeedbackForWorker({
    artifactPath: 'artifacts/after.png',
    runId: 'run-7',
    width: 1170,
    height: 2532,
    overallNote: 'Header overlaps\nstatus bar',
    annotations: [
      point('a1', 0.5, 0.05, 'Add safe-area top inset\nfor iOS notch'),
      area('a2', 0.05, 0.8, 0.9, 0.12, 'Raise footer CTA'),
    ],
  });

  assert.equal(message.includes('\n'), false);
  assert.equal(message.includes('\r'), false);
  assert.match(message, /not an approval/iu);
  assert.ok(message.includes('artifacts/after.png (run run-7)'));
  assert.ok(message.includes('Dimensions 1170x2532.'));
  assert.ok(message.includes('Overall note: Header overlaps status bar.'));
  assert.ok(message.includes('#1 Point (x=0.50, y=0.05): Add safe-area top inset for iOS notch'));
  assert.ok(message.includes('#2 Area (x=0.05, y=0.80, w=0.90, h=0.12): Raise footer CTA'));
});

test('appends formatted feedback cleanly to composer drafts', () => {
  assert.equal(appendVisualFeedbackToDraft('', '### Visual feedback'), '### Visual feedback');
  assert.equal(appendVisualFeedbackToDraft('   ', '### Visual feedback'), '### Visual feedback');
  assert.equal(
    appendVisualFeedbackToDraft('Please polish this screen.', '### Visual feedback'),
    'Please polish this screen.\n\n### Visual feedback',
  );
  assert.equal(
    appendVisualFeedbackToDraft('Please polish this screen.\n\n', '### Visual feedback'),
    'Please polish this screen.\n\n### Visual feedback',
  );
  assert.equal(appendVisualFeedbackToDraft('Keep me', '   '), 'Keep me');
});

test('resolves attachment image URIs, capture views, and gateway STT availability', () => {
  assert.equal(
    resolveAttachmentImageUri({
      kind: 'image',
      mimeType: 'image/png',
      previewUri: 'file:///tmp/shot.png',
      base64: 'AAAA',
    }),
    'file:///tmp/shot.png',
  );
  assert.equal(
    resolveAttachmentImageUri({
      kind: 'image',
      mimeType: 'image/jpeg',
      previewUri: undefined,
      base64: '/9j/4AAQ',
    }),
    'data:image/jpeg;base64,/9j/4AAQ',
  );
  assert.equal(
    resolveAttachmentImageUri({
      kind: 'document',
      mimeType: 'text/plain',
      previewUri: 'file:///tmp/log.txt',
      base64: 'aGk=',
    }),
    null,
  );

  const capture = toUniversalCaptureView({
    uri: 'https://gw.test/artifacts/shot.png',
    label: 'Home screen',
    artifactPath: 'artifacts/shot.png',
    headers: { Authorization: 'Bearer tok' },
    width: 390,
    height: 844,
  });
  assert.deepEqual(capture, {
    surfaceId: UNIVERSAL_SURFACE_ID,
    captureId: UNIVERSAL_CAPTURE_ID,
    platform: 'Home screen',
    artifactPath: 'artifacts/shot.png',
    image: {
      uri: 'https://gw.test/artifacts/shot.png',
      headers: { Authorization: 'Bearer tok' },
    },
    width: 390,
    height: 844,
  });

  const localCapture = toUniversalCaptureView({ uri: 'file:///tmp/photo.jpg' });
  assert.deepEqual(localCapture.image, { uri: 'file:///tmp/photo.jpg' });

  assert.equal(
    isAnnotatorVoiceDictationAvailable({
      connected: true,
      gatewayVoiceStt: {
        enabled: true,
        maxBytes: 1_000_000,
        maxDurationSec: 60,
        acceptedMimeTypes: ['audio/mp4'],
      },
    }),
    true,
  );
  assert.equal(
    isAnnotatorVoiceDictationAvailable({
      connected: false,
      gatewayVoiceStt: {
        enabled: true,
        maxBytes: 1_000_000,
        maxDurationSec: 60,
        acceptedMimeTypes: ['audio/mp4'],
      },
    }),
    false,
  );
  assert.equal(
    isAnnotatorVoiceDictationAvailable({
      connected: true,
      gatewayVoiceStt: {
        enabled: false,
        maxBytes: 0,
        maxDurationSec: 0,
        acceptedMimeTypes: [],
      },
    }),
    false,
  );
  assert.equal(
    isAnnotatorVoiceDictationAvailable({ connected: true, gatewayVoiceStt: null }),
    false,
  );
});
