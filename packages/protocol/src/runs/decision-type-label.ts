import type { DecisionType } from '../contracts/runs.js';

function humanizeDecisionTypeSuffix(value: string): string {
  return value
    .split('_')
    .filter(Boolean)
    .map((part) => `${part.slice(0, 1).toUpperCase()}${part.slice(1)}`)
    .join(' ');
}

/** Human-readable label for a pending decision type shared across Command Center and Companion. */
export function formatDecisionTypeLabel(type: DecisionType | string): string {
  switch (type) {
    case 'collision_check':
      return 'Collision check';
    case 'plan_confirmation':
      return 'Plan confirmation';
    case 'retrospective':
      return 'Retrospective';
    case 'review_posting':
      return 'Review posting';
    case 'blocked_alert':
      return 'Blocked alert';
    case 'review_comments':
      return 'Review comments';
    case 'ci_ci_timeout':
      return 'CI timeout';
    case 'ci_ci_failed':
      return 'CI failed';
    case 'ci_merge_conflict':
      return 'Merge conflict';
    case 'ci_review_comments':
      return 'Review comments';
    case 'ci_review_comments_early':
      return 'Early review comments';
    case 'improvement':
      return 'Improvement';
    case 'recipe_strategy':
      return 'Recipe strategy';
    case 'monitor_context_too_large':
      return 'Context too large';
    default:
      if (type.startsWith('engine_')) {
        return `Engine ${humanizeDecisionTypeSuffix(type.slice('engine_'.length))}`;
      }
      if (type.startsWith('monitor_')) {
        return `Monitor ${humanizeDecisionTypeSuffix(type.slice('monitor_'.length))}`;
      }
      if (type.startsWith('ci_')) {
        return `CI ${humanizeDecisionTypeSuffix(type.slice('ci_'.length))}`;
      }
      return humanizeDecisionTypeSuffix(type);
  }
}
