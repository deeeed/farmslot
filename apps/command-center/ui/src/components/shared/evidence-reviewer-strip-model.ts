import type { AcceptanceClaimTone } from '@farmslot/review-dispatch';

export type EvidenceReviewerStripTone = 'ok' | 'warn' | 'fail' | 'muted';

export interface EvidenceReviewerStripItem {
  id: string;
  shortLabel: string;
  text: string;
  tone: EvidenceReviewerStripTone;
}

export interface EvidenceReviewerStripSummary {
  items: readonly EvidenceReviewerStripItem[];
  total: number;
  verifiedCount: number;
  issueCount: number;
  pendingCount: number;
  progressLabel: string;
  progressTone: EvidenceReviewerStripTone;
}

export function mapEvidenceReviewerTone(tone?: AcceptanceClaimTone): EvidenceReviewerStripTone {
  switch (tone) {
    case 'proven':
    case 'verified':
    case 'checked':
      return 'ok';
    case 'issue':
      return 'fail';
    case 'pending':
      return 'warn';
    case 'untestable':
    default:
      return 'muted';
  }
}

export function buildEvidenceReviewerStrip(
  claims: readonly { id: string; text: string }[],
  toneById: ReadonlyMap<string, AcceptanceClaimTone>,
): EvidenceReviewerStripSummary {
  let verifiedCount = 0;
  let issueCount = 0;
  let pendingCount = 0;

  const items: EvidenceReviewerStripItem[] = claims.map((claim) => {
    const tone = mapEvidenceReviewerTone(toneById.get(claim.id));
    if (tone === 'ok') verifiedCount += 1;
    else if (tone === 'fail') issueCount += 1;
    else if (tone === 'warn') pendingCount += 1;
    const trimmed = claim.id.trim();
    const shortLabel = trimmed.length <= 10 ? trimmed : `${trimmed.slice(0, 9)}…`;
    return {
      id: claim.id,
      shortLabel,
      text: claim.text,
      tone,
    };
  });

  const total = items.length;
  const progressTone: EvidenceReviewerStripTone =
    total === 0 ? 'muted' : issueCount > 0 ? 'fail' : verifiedCount === total ? 'ok' : 'warn';

  return {
    items,
    total,
    verifiedCount,
    issueCount,
    pendingCount,
    progressLabel: `${verifiedCount}/${total} verified`,
    progressTone,
  };
}

export function stepAdjacentClaimId(
  orderedIds: readonly string[],
  currentId: string,
  direction: -1 | 1,
): string | null {
  if (orderedIds.length === 0) return null;
  const currentIndex = orderedIds.indexOf(currentId);
  if (currentIndex < 0) {
    return direction > 0 ? orderedIds[0]! : orderedIds[orderedIds.length - 1]!;
  }
  const nextIndex = currentIndex + direction;
  if (nextIndex < 0 || nextIndex >= orderedIds.length) return null;
  return orderedIds[nextIndex]!;
}

const INTERACTIVE_FORM_TAGS = new Set(['INPUT', 'TEXTAREA', 'SELECT']);

export function isEditableShortcutTarget(target: {
  tagName?: string;
  isContentEditable?: boolean;
}): boolean {
  if (target.isContentEditable) return true;
  if (!target.tagName) return false;
  return INTERACTIVE_FORM_TAGS.has(target.tagName.toUpperCase());
}

export function shouldIgnoreReviewerKeyEvent(event: {
  metaKey?: boolean;
  ctrlKey?: boolean;
  altKey?: boolean;
  composedPath?: () => readonly unknown[];
}): boolean {
  if (event.metaKey || event.ctrlKey || event.altKey) return true;
  const path = event.composedPath?.() ?? [];
  return path.some((node) => {
    if (!node || typeof node !== 'object') return false;
    const tagName =
      'tagName' in node && typeof node.tagName === 'string' ? node.tagName : undefined;
    const isContentEditable =
      'isContentEditable' in node && typeof node.isContentEditable === 'boolean'
        ? node.isContentEditable
        : false;
    return isEditableShortcutTarget({ tagName, isContentEditable });
  });
}
