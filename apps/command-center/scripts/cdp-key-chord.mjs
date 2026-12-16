// CDP Input.dispatchKeyEvent fields for a key chord such as `Enter`, `Alt+Enter` or `/`.
const MODIFIERS = { Alt: 1, Control: 2, Meta: 4, Shift: 8 };
const KEY_CODES = { Enter: 13, Escape: 27, Tab: 9, '/': 191 };

export const KEY_CHORD_USAGE = '[Alt+|Control+|Meta+|Shift+]<1-9|Enter|Escape|Tab|/>';

/** The key event for `chord`, or undefined when it names an unsupported key or modifier. */
export function keyChordEvent(chord) {
  const names = chord.split('+');
  const key = names.pop();
  if (!names.every((name) => Object.hasOwn(MODIFIERS, name))) return undefined;
  const modifiers = names.reduce((bits, name) => bits | MODIFIERS[name], 0);
  const keyCode = KEY_CODES[key] ?? (/^[1-9]$/.test(key) ? key.charCodeAt(0) : undefined);
  if (keyCode === undefined) return undefined;
  const code = /^[1-9]$/.test(key) ? `Digit${key}` : key === '/' ? 'Slash' : key;
  return {
    key,
    code,
    modifiers,
    windowsVirtualKeyCode: keyCode,
    nativeVirtualKeyCode: keyCode,
    // A bare `/` types its character, as a real keypress does.
    ...(key === '/' && !modifiers ? { text: '/' } : {}),
  };
}
