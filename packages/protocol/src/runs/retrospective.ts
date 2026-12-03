import {
  RETROSPECTIVE_ACTION_IDS,
  RETROSPECTIVE_BATCH_EXTRACTED_ACTION,
  type RetrospectiveActionId,
  type RetrospectiveResolvedAction,
} from '../contracts/runs.js';

export type RetrospectiveResolvedActionTone = 'positive' | 'accent' | 'warning' | 'muted';

export interface RetrospectiveResolvedActionPresentation {
  actionId: RetrospectiveResolvedAction | (string & {});
  label: string;
  badgeLabel: string;
  description: string;
  tone: RetrospectiveResolvedActionTone;
}

export function isRetrospectiveActionId(actionId: string): actionId is RetrospectiveActionId {
  return (RETROSPECTIVE_ACTION_IDS as readonly string[]).includes(actionId);
}

/**
 * Presentation metadata for resolved retrospective decision actions.
 * Keeps `accept`, `batch-extracted`, `rework`, `dismiss`, and `superseded`
 * visually and semantically distinct across UI surfaces.
 */
export function retrospectiveResolvedActionPresentation(
  resolvedAction: string | undefined,
): RetrospectiveResolvedActionPresentation {
  switch (resolvedAction) {
    case 'accept':
      return {
        actionId: 'accept',
        label: 'Accepted for learning',
        badgeLabel: 'Accepted',
        description: 'Sent to the improvement engine for template-improvement analysis.',
        tone: 'positive',
      };
    case RETROSPECTIVE_BATCH_EXTRACTED_ACTION:
      return {
        actionId: RETROSPECTIVE_BATCH_EXTRACTED_ACTION,
        label: 'Batch-extracted',
        badgeLabel: 'Batch-extracted',
        description:
          'Consolidated into curated learnings via bulk retrospective pass (improvement engine skipped).',
        tone: 'accent',
      };
    case 'rework':
      return {
        actionId: 'rework',
        label: 'Learning rejected',
        badgeLabel: 'Rejected',
        description: 'Rejected as learning input without reopening the run.',
        tone: 'warning',
      };
    case 'dismiss':
      return {
        actionId: 'dismiss',
        label: 'Dismissed',
        badgeLabel: 'Dismissed',
        description: 'Dismissed without triggering improvement analysis.',
        tone: 'muted',
      };
    case 'superseded':
      return {
        actionId: 'superseded',
        label: 'Superseded',
        badgeLabel: 'Superseded',
        description: 'Replaced by a newer family retrospective decision.',
        tone: 'muted',
      };
    default: {
      const actionId = resolvedAction || 'resolved';
      return {
        actionId,
        label: resolvedAction || 'Resolved',
        badgeLabel: resolvedAction || 'Resolved',
        description: 'Retrospective decision resolved.',
        tone: 'muted',
      };
    }
  }
}
