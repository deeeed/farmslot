// Key input for the browser proofs, through the DevTools protocol.
/** The Command key among the modifiers of a key event. */
export const META = 4;
/** The Option key, also among those of a mouse event. */
export const ALT = 1;
const VIRTUAL = { Backspace: 8, Enter: 13, Escape: 27, Tab: 9, ArrowDown: 40, ArrowUp: 38 };

/** Real key events on one page. */
export function keyboard(page) {
  const press = async (key, modifiers = 0) => {
    const letter = key.length === 1;
    const event = {
      key,
      code: letter ? `Key${key.toUpperCase()}` : key,
      windowsVirtualKeyCode: letter ? key.toUpperCase().charCodeAt(0) : VIRTUAL[key],
      modifiers,
    };
    await page.session.call('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...event });
    await page.session.call('Input.dispatchKeyEvent', { type: 'keyUp', ...event });
  };
  const type = async (text) => {
    for (const char of text) {
      await page.session.call('Input.dispatchKeyEvent', { type: 'keyDown', key: char, text: char });
      await page.session.call('Input.dispatchKeyEvent', { type: 'keyUp', key: char });
    }
  };
  return { press, type };
}
