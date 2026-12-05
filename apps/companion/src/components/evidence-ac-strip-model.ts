import type { AcceptanceClaimTone } from '@farmslot/review-dispatch';

export type AcStoryStatusTone = 'ok' | 'warn' | 'fail' | 'muted';

export interface AcStoryRowInput {
  claimId: string;
  claimText: string;
  claimTone?: AcceptanceClaimTone;
  hasBeforeAfterPair: boolean;
  hasVideoClip: boolean;
  mediaCount: number;
}

export interface AcStoryPill {
  claimId: string;
  shortLabel: string;
  claimText: string;
  statusTone: AcStoryStatusTone;
  mediaBadge: string | null;
  accessibilityLabel: string;
}

export interface AcStoryStripModel {
  pills: readonly AcStoryPill[];
  total: number;
  verifiedCount: number;
  issueCount: number;
  pendingCount: number;
  progressLabel: string;
  progressTone: AcStoryStatusTone;
}

export function mapClaimToneToStripStatus(tone?: AcceptanceClaimTone): AcStoryStatusTone {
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

export function formatAcShortLabel(claimId: string, maxLength = 10): string {
  const trimmed = claimId.trim();
  if (trimmed.length <= maxLength) return trimmed;
  return `${trimmed.slice(0, Math.max(1, maxLength - 1))}…`;
}

export function formatAcMediaBadge(input: {
  hasBeforeAfterPair: boolean;
  hasVideoClip: boolean;
  mediaCount: number;
}): string | null {
  if (input.hasBeforeAfterPair) return 'B/A';
  if (input.hasVideoClip) return '▶';
  if (input.mediaCount > 0) return String(input.mediaCount);
  return null;
}

export function buildAcStoryStripModel(rows: readonly AcStoryRowInput[]): AcStoryStripModel {
  let verifiedCount = 0;
  let issueCount = 0;
  let pendingCount = 0;

  const pills: AcStoryPill[] = rows.map((row) => {
    const statusTone = mapClaimToneToStripStatus(row.claimTone);
    if (statusTone === 'ok') verifiedCount += 1;
    else if (statusTone === 'fail') issueCount += 1;
    else if (statusTone === 'warn') pendingCount += 1;

    const shortLabel = formatAcShortLabel(row.claimId);
    const mediaBadge = formatAcMediaBadge(row);
    const statusWord =
      statusTone === 'ok'
        ? 'verified'
        : statusTone === 'fail'
          ? 'issue'
          : statusTone === 'warn'
            ? 'pending review'
            : 'unverified';
    return {
      claimId: row.claimId,
      shortLabel,
      claimText: row.claimText,
      statusTone,
      mediaBadge,
      accessibilityLabel: `${row.claimId}, ${statusWord}${mediaBadge ? `, ${mediaBadge}` : ''}`,
    };
  });

  const total = pills.length;
  const progressTone: AcStoryStatusTone =
    total === 0 ? 'muted' : issueCount > 0 ? 'fail' : verifiedCount === total ? 'ok' : 'warn';

  return {
    pills,
    total,
    verifiedCount,
    issueCount,
    pendingCount,
    progressLabel: `${verifiedCount}/${total} verified`,
    progressTone,
  };
}
