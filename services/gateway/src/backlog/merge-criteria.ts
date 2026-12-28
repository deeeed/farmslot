import { extractBacklogAcceptanceCriteria, stripCriterionLabel } from './spec.js';

// `AC-1: Text`, `AC1: Text` and `1. Text` state the same criterion: the tracker parser drops list
// numbers and keeps labels, the spec parser does the opposite.
function criterionKey(criterion: string): string {
  return stripCriterionLabel(
    criterion
      .trim()
      .replace(/^\d+[.)]\s+/, '')
      .replace(/^(\*\*|__)?AC(?=\d)/i, '$1AC-'),
  ).trim();
}

/** Every ticket criterion as authored, then the spec's criteria the ticket does not already state. */
export function mergeSpecCriteria(ticketCriteria: string[], specMarkdown: string): string[] {
  const stated = new Set(ticketCriteria.map(criterionKey));
  const added = extractBacklogAcceptanceCriteria(specMarkdown).filter(
    (criterion) => !stated.has(criterionKey(criterion)),
  );
  return [...new Set([...ticketCriteria, ...added])];
}
