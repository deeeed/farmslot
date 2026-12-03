import type { GatewayVoiceSttCapability, VisualReviewAnnotation } from '@farmslot/protocol';

import type { VisualReviewCaptureView } from '../features/visual-review/visual-review-controller';

import type { ArtifactHttpHeaders } from './artifact-url';
import type { CompanionDraftAttachment } from './native-attachments';

export const UNIVERSAL_SURFACE_ID = 'universal-image';
export const UNIVERSAL_CAPTURE_ID = 'single';

/** Co-Pilot draft handoff budget for structured multi-pin visual feedback. */
export const UNIVERSAL_COPILOT_DRAFT_MAX_LENGTH = 4_000;

export interface UniversalImageTarget {
  uri: string;
  label?: string;
  artifactPath?: string;
  width?: number;
  height?: number;
  runId?: string;
  recipeRunId?: string;
  bundleDigest?: string;
  headers?: ArtifactHttpHeaders;
  sha256?: string;
}

export interface UniversalVisualFeedbackInput {
  label?: string;
  artifactPath?: string;
  width?: number;
  height?: number;
  runId?: string;
  recipeRunId?: string;
  bundleDigest?: string;
  annotations: readonly VisualReviewAnnotation[];
  overallNote?: string;
}

const CONTROL_CHARS_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/gu;

function stripControlChars(value: string): string {
  return value.replace(CONTROL_CHARS_RE, '');
}

function collapseToSingleLine(value: string): string {
  return stripControlChars(value)
    .replace(/\r\n?|\n|\t/gu, ' ')
    .replace(/ {2,}/gu, ' ')
    .trim();
}

function basenameOf(path: string | undefined): string {
  if (!path) return '';
  const cleaned = path.split('?')[0]?.split('#')[0] ?? path;
  return cleaned.split('/').filter(Boolean).pop() ?? '';
}

function positiveDimension(value: number | undefined): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.round(value)
    : null;
}

/**
 * CommonMark-safe inline code span for filenames, artifact paths, and IDs.
 * Collapses newlines so metadata can never break out of headings or bullets.
 */
export function escapeMarkdownInlineCode(value: string): string {
  const singleLine = collapseToSingleLine(value);
  if (!singleLine) return '``';
  let maxBackticks = 0;
  for (const match of singleLine.matchAll(/`+/gu)) {
    if (match[0].length > maxBackticks) maxBackticks = match[0].length;
  }
  const fence = '`'.repeat(maxBackticks + 1);
  const needsPadding =
    singleLine.startsWith('`') ||
    singleLine.endsWith('`') ||
    (singleLine.startsWith(' ') && singleLine.endsWith(' ') && singleLine.trim().length > 0);
  return needsPadding ? `${fence} ${singleLine} ${fence}` : `${fence}${singleLine}${fence}`;
}

/**
 * Sanitizes freeform designer comments for structured markdown output while keeping
 * natural punctuation and inline code readable.
 */
export function escapeMarkdownComment(value: string): string {
  const normalized = stripControlChars(value).replace(/\r\n?/gu, '\n').trim();
  if (!normalized) return '';
  return normalized
    .replace(/```/gu, '\\`\\`\\`')
    .split('\n')
    .map((line) =>
      line
        .replace(/^(\s*)(#{1,6})(?=\s|$)/u, '$1\\$2')
        .replace(/^(\s*)(---+|\*\*\*+|___+)\s*$/u, '$1\\$2'),
    )
    .join('\n');
}

function formatListItemComment(value: string): string {
  const escaped = escapeMarkdownComment(value);
  if (!escaped) return '';
  return escaped
    .split('\n')
    .map((line, index) => {
      if (index === 0) return line;
      const safeContinuation = line.replace(/^(\s*)([-*+]\s|\d+\.\s|>\s?)/u, '$1\\$2').trimEnd();
      return safeContinuation ? `   ${safeContinuation}` : '';
    })
    .join('\n');
}

export function formatNormalizedCoordinate(value: number): string {
  const clamped = Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : 0;
  return clamped.toFixed(2);
}

export function formatAnnotationCoordinates(annotation: VisualReviewAnnotation): string {
  const x = formatNormalizedCoordinate(annotation.x);
  const y = formatNormalizedCoordinate(annotation.y);
  if (annotation.shape === 'area') {
    const w = formatNormalizedCoordinate(annotation.width);
    const h = formatNormalizedCoordinate(annotation.height);
    return `(x=${x}, y=${y}, w=${w}, h=${h})`;
  }
  return `(x=${x}, y=${y})`;
}

export function describedUniversalAnnotations(
  annotations: readonly VisualReviewAnnotation[],
): VisualReviewAnnotation[] {
  return annotations.filter((annotation) => annotation.body.trim().length > 0);
}

export function countUndescribedAnnotations(
  annotations: readonly VisualReviewAnnotation[],
): number {
  return annotations.reduce(
    (count, annotation) => count + (annotation.body.trim().length === 0 ? 1 : 0),
    0,
  );
}

export function hasUniversalVisualFeedback(
  input: Pick<UniversalVisualFeedbackInput, 'annotations' | 'overallNote'>,
): boolean {
  return (
    Boolean(input.overallNote?.trim()) ||
    describedUniversalAnnotations(input.annotations).length > 0
  );
}

/**
 * Formats single-image visual annotations into concise, agent-ready markdown with
 * normalized `(x, y)` / `(x, y, w, h)` coordinates. Returns `''` when there is neither
 * an overall note nor any described annotation.
 */
export function formatUniversalVisualFeedback(input: UniversalVisualFeedbackInput): string {
  const described = describedUniversalAnnotations(input.annotations);
  const overall = escapeMarkdownComment(input.overallNote ?? '');
  if (!overall && described.length === 0) return '';

  const label =
    collapseToSingleLine(input.label ?? '') || collapseToSingleLine(basenameOf(input.artifactPath));
  const artifactPath = collapseToSingleLine(input.artifactPath ?? '');
  const runId = collapseToSingleLine(input.runId ?? '');
  const recipeRunId = collapseToSingleLine(input.recipeRunId ?? '');
  const bundleDigest = collapseToSingleLine(input.bundleDigest ?? '');
  const width = positiveDimension(input.width);
  const height = positiveDimension(input.height);

  const lines: string[] = [];
  lines.push(
    label ? `### Visual feedback: ${escapeMarkdownInlineCode(label)}` : '### Visual feedback',
  );

  const qualifiers: string[] = [];
  if (runId) qualifiers.push(`run ${escapeMarkdownInlineCode(runId)}`);
  if (recipeRunId) qualifiers.push(`attempt ${escapeMarkdownInlineCode(recipeRunId)}`);
  if (bundleDigest) qualifiers.push(`bundle ${escapeMarkdownInlineCode(bundleDigest)}`);

  const meta: string[] = [];
  if (artifactPath) {
    meta.push(
      qualifiers.length > 0
        ? `- Artifact: ${escapeMarkdownInlineCode(artifactPath)} (${qualifiers.join(', ')})`
        : `- Artifact: ${escapeMarkdownInlineCode(artifactPath)}`,
    );
  } else if (qualifiers.length > 0) {
    meta.push(`- Source: ${qualifiers.join(', ')}`);
  }
  if (width !== null && height !== null) {
    meta.push(`- Dimensions: ${width}×${height}`);
  }
  if (meta.length > 0) {
    lines.push(...meta);
  }

  if (overall) {
    lines.push('', `**Overall note:** ${overall}`);
  }

  if (described.length > 0) {
    lines.push('', '**Annotations:**');
    described.forEach((annotation, index) => {
      const kind = annotation.shape === 'area' ? 'Area' : 'Point';
      const coords = formatAnnotationCoordinates(annotation);
      const comment = formatListItemComment(annotation.body);
      lines.push(`${index + 1}. **${kind}** \`${coords}\` — ${comment}`);
    });
  }

  return lines.join('\n');
}

/**
 * Single-line worker feedback safe for `terminal.send` (`tmux send-keys -l`),
 * with an explicit non-approval preamble so workers apply fixes and re-capture.
 */
export function formatUniversalVisualFeedbackForWorker(
  input: UniversalVisualFeedbackInput,
): string {
  const described = describedUniversalAnnotations(input.annotations);
  const overall = collapseToSingleLine(input.overallNote ?? '');
  if (!overall && described.length === 0) return '';

  const artifactPath = collapseToSingleLine(input.artifactPath ?? '');
  const label = collapseToSingleLine(input.label ?? '');
  const runId = collapseToSingleLine(input.runId ?? '');
  const recipeRunId = collapseToSingleLine(input.recipeRunId ?? '');
  const bundleDigest = collapseToSingleLine(input.bundleDigest ?? '');
  const width = positiveDimension(input.width);
  const height = positiveDimension(input.height);

  const subject = artifactPath || label || 'screenshot';
  const qualifiers = [
    runId ? `run ${runId}` : '',
    recipeRunId ? `attempt ${recipeRunId}` : '',
    bundleDigest ? `bundle ${bundleDigest}` : '',
  ].filter(Boolean);
  const parts: string[] = [
    `Operator visual feedback for ${subject}${qualifiers.length > 0 ? ` (${qualifiers.join(', ')})` : ''} (not an approval — apply these changes and re-capture):`,
  ];
  if (width !== null && height !== null) {
    parts.push(`Dimensions ${width}x${height}.`);
  }
  if (overall) {
    parts.push(`Overall note: ${overall}.`);
  }
  if (described.length > 0) {
    const items = described.map((annotation, index) => {
      const kind = annotation.shape === 'area' ? 'Area' : 'Point';
      const coords = formatAnnotationCoordinates(annotation);
      const comment = collapseToSingleLine(annotation.body);
      return `#${index + 1} ${kind} ${coords}: ${comment}`;
    });
    parts.push(`Annotations: ${items.join('; ')}.`);
  }
  return parts.join(' ');
}

export function appendVisualFeedbackToDraft(
  existingDraft: string,
  feedbackMarkdown: string,
): string {
  const trimmedFeedback = feedbackMarkdown.trim();
  if (!trimmedFeedback) return existingDraft;
  const trimmedExisting = existingDraft.trimEnd();
  if (!trimmedExisting.trim()) return trimmedFeedback;
  return `${trimmedExisting}\n\n${trimmedFeedback}`;
}

export function resolveAttachmentImageUri(
  attachment: Pick<CompanionDraftAttachment, 'kind' | 'previewUri' | 'base64' | 'mimeType'>,
): string | null {
  if (attachment.kind !== 'image') return null;
  const previewUri = attachment.previewUri?.trim();
  if (previewUri) return previewUri;
  const base64 = attachment.base64?.trim();
  if (base64) return `data:${attachment.mimeType};base64,${base64}`;
  return null;
}

export function toUniversalCaptureView(target: UniversalImageTarget): VisualReviewCaptureView {
  const label = collapseToSingleLine(target.label ?? '');
  const artifactPath = collapseToSingleLine(target.artifactPath ?? '') || label || 'image';
  const hasHeaders = Boolean(target.headers && Object.keys(target.headers).length > 0);
  return {
    surfaceId: UNIVERSAL_SURFACE_ID,
    captureId: UNIVERSAL_CAPTURE_ID,
    platform: label || basenameOf(target.artifactPath) || 'image',
    artifactPath,
    image: hasHeaders ? { uri: target.uri, headers: target.headers } : { uri: target.uri },
    ...(positiveDimension(target.width) !== null
      ? { width: positiveDimension(target.width)! }
      : {}),
    ...(positiveDimension(target.height) !== null
      ? { height: positiveDimension(target.height)! }
      : {}),
  };
}

/**
 * Gateway STT availability check for optional voice dictation inside the universal annotator.
 * Falls back gracefully to plain text input when offline or when gateway STT is disabled.
 */
export function isAnnotatorVoiceDictationAvailable(input: {
  connected: boolean;
  gatewayVoiceStt: GatewayVoiceSttCapability | null | undefined;
}): boolean {
  return input.connected && input.gatewayVoiceStt?.enabled === true;
}
