import {
  type InteractiveCardLink,
  type InteractiveClientSettingCard,
  type NativeInteractiveCard,
  operatorPrefLabel,
  operatorPrefValueLabel,
  resolveCommandCenterCardTarget,
} from '@farmslot/protocol';

/** The proposal as text. The CLI may sign in as another identity, so it never applies one. */
export function clientSettingCardLines(card: InteractiveClientSettingCard): string[] {
  const proposal = `${operatorPrefLabel(card.setting)} → ${operatorPrefValueLabel(card.value)}`;
  return [
    ...(card.reason ? [card.reason] : []),
    `${proposal} (apply in Command Center or Companion)`,
  ];
}

export function cardLinkPlainText({ label, target, description }: InteractiveCardLink): string {
  const route = resolveCommandCenterCardTarget(target);
  return `-> ${label} (${route})${description ? ` — ${description}` : ''}`;
}

/** Links shown under a card's body; a `navigate` card's links are its body. */
export function envelopeLinks(card: NativeInteractiveCard): readonly InteractiveCardLink[] {
  if (card.kind === 'client-setting')
    return [{ label: 'Show in Settings', target: card.openTarget }];
  return card.kind === 'navigate' ? [] : (card.links ?? []);
}

export function clientSettingCardPlainText(card: InteractiveClientSettingCard): string[] {
  return [...clientSettingCardLines(card), ...envelopeLinks(card).map(cardLinkPlainText)];
}
