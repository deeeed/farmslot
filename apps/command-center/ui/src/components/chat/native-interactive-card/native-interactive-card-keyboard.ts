import type { NativeInteractiveCardHost } from './native-interactive-card-types.js';

/**
 * Keydown handler for a card's single-line input: Enter, Cmd+Enter and Ctrl+Enter run the card's
 * primary action when its button is enabled. An Enter that commits IME text never submits.
 */
export function submitOnEnter(
  host: NativeInteractiveCardHost,
  submit: () => Promise<void>,
  canSubmit: () => boolean = () => true,
): (event: KeyboardEvent) => void {
  return (event) => {
    if (event.key !== 'Enter' || event.shiftKey || event.altKey) return;
    // keyCode 229 covers Safari, which ends composition before the committing keydown.
    if (event.isComposing || event.keyCode === 229) return;
    if (host.locked || !canSubmit()) return;
    event.preventDefault();
    void submit();
  };
}
