import type { InteractiveChoiceCard } from '@farmslot/protocol';

/** Merge picked options and typed text into one answer list per question. */
export function resolveChoiceAnswers(
  card: InteractiveChoiceCard,
  selectedOptions: ReadonlyMap<string, string[]> | undefined,
  customInputs: ReadonlyMap<string, string> | undefined,
): Map<string, string[]> {
  return new Map(
    card.questions.map((question) => {
      const custom = (customInputs?.get(question.id) ?? '').trim();
      const picked = selectedOptions?.get(question.id) ?? [];
      if (!custom) return [question.id, picked];
      if (!question.multiSelect) return [question.id, [custom]];
      return [question.id, picked.includes(custom) ? picked : [...picked, custom]];
    }),
  );
}
