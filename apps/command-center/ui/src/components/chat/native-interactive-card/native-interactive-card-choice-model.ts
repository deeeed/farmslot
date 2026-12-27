import {
  type InteractiveChoiceCard,
  type InteractiveChoiceQuestion,
  unansweredChoiceQuestions,
} from '@farmslot/protocol';

export interface ChoiceSelectionUpdate {
  selectedOptions: Map<string, string[]>;
  customInputs: Map<string, string>;
}

export function computeToggledChoiceOption(
  selectedOptions: Map<string, string[]>,
  customInputs: Map<string, string>,
  question: InteractiveChoiceQuestion,
  label: string,
): ChoiceSelectionUpdate {
  const current = selectedOptions.get(question.id) ?? [];
  const nextSelected = new Map(selectedOptions);
  let nextCustom = customInputs;

  if (question.multiSelect) {
    const next = current.includes(label)
      ? current.filter((item) => item !== label)
      : [...current, label];
    nextSelected.set(question.id, next);
  } else {
    nextSelected.set(question.id, [label]);
    if (customInputs.get(question.id)) {
      nextCustom = new Map(customInputs);
      nextCustom.delete(question.id);
    }
  }

  return { selectedOptions: nextSelected, customInputs: nextCustom };
}

export function computeUpdatedChoiceCustomInput(
  selectedOptions: Map<string, string[]>,
  customInputs: Map<string, string>,
  question: InteractiveChoiceQuestion,
  value: string,
): ChoiceSelectionUpdate {
  const nextCustom = new Map(customInputs);
  nextCustom.set(question.id, value);
  let nextSelected = selectedOptions;
  if (!question.multiSelect && value.trim()) {
    nextSelected = new Map(selectedOptions);
    nextSelected.delete(question.id);
  }
  return { selectedOptions: nextSelected, customInputs: nextCustom };
}

export function resolveChoiceAnswers(
  card: InteractiveChoiceCard,
  selectedOptions: ReadonlyMap<string, string[]>,
  customInputs: ReadonlyMap<string, string>,
): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const question of card.questions) {
    const custom = (customInputs.get(question.id) ?? '').trim();
    const picked = selectedOptions.get(question.id) ?? [];
    if (question.multiSelect) {
      const combined = [...picked];
      if (custom && !combined.includes(custom)) combined.push(custom);
      out.set(question.id, combined);
    } else {
      out.set(question.id, custom ? [custom] : picked);
    }
  }
  return out;
}

export function canSubmitChoiceAnswers(
  card: InteractiveChoiceCard,
  selectedOptions: ReadonlyMap<string, string[]>,
  customInputs: ReadonlyMap<string, string>,
): boolean {
  const answers = resolveChoiceAnswers(card, selectedOptions, customInputs);
  return unansweredChoiceQuestions(card, answers).length === 0;
}
