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

/** List the 1-based numbers of the choice-card questions that have no answer yet. */
export function unansweredChoiceQuestions(
  card: InteractiveChoiceCard,
  answers: ReadonlyMap<string, readonly string[]>,
): number[] {
  return card.questions.flatMap((question, index) =>
    (answers.get(question.id)?.length ?? 0) > 0 ? [] : [index + 1],
  );
}

/** Say which answers a choice card still needs before submit, or '' when it is complete. */
export function formatUnansweredChoiceHint(
  card: InteractiveChoiceCard,
  answers: ReadonlyMap<string, readonly string[]>,
): string {
  const unanswered = unansweredChoiceQuestions(card, answers);
  if (unanswered.length === 0) return '';
  if (card.questions.length === 1) {
    return card.questions[0]?.allowCustom === false
      ? 'Select an option'
      : 'Select an option or type a custom answer';
  }
  return unanswered.length === 1
    ? `Answer question ${unanswered[0]} to submit`
    : `Answer ${unanswered.length} remaining questions`;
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
