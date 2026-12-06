import type { InteractiveChoiceCard, InteractiveDispatchSelection } from '../interactive-cards.js';

/** Build a compact one-line receipt summary for an operator's choice-card answers. */
export function summarizeChoiceAnswers(
  card: InteractiveChoiceCard,
  answers: ReadonlyMap<string, readonly string[]>,
): string {
  const parts: string[] = [];
  for (const question of card.questions) {
    const picked = (answers.get(question.id) ?? []).map((item) => item.trim()).filter(Boolean);
    if (picked.length > 0) parts.push(picked.join(', '));
  }
  return parts.join(' · ') || 'Submitted';
}

/** Build a compact one-line receipt summary for a dispatch-card selection. */
export function summarizeDispatchSelection(selection: InteractiveDispatchSelection): string {
  const parts = [
    selection.project?.trim(),
    selection.task?.trim(),
    selection.flow?.trim(),
    [selection.runner?.trim(), selection.model?.trim(), selection.effort?.trim()]
      .filter(Boolean)
      .join(' / '),
    selection.slot?.trim() || selection.machine?.trim(),
  ].filter(Boolean);
  return parts.join(' · ') || 'Confirmed defaults';
}
