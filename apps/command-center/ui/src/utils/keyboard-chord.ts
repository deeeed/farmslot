// Keyboard chords such as `Mod+Shift+B`: parse, match a key press, record one, and show one.
// `Mod` is Cmd on a Mac and Ctrl elsewhere; `Ctrl` is the Control key of a Mac.

export interface ChordKeyEvent {
  key: string;
  code?: string;
  metaKey?: boolean;
  ctrlKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
  getModifierState?(key: string): boolean;
}

/**
 * AltGr types text: on Windows it arrives as Ctrl+Alt, so its presses are never shortcuts nor
 * something to record.
 */
function typesWithAltGraph(event: ChordKeyEvent): boolean {
  return Boolean(event.getModifierState?.('AltGraph'));
}

export interface Chord {
  mod: boolean;
  ctrl: boolean;
  alt: boolean;
  shift: boolean;
  /** `B`, `1`, `[`, `Left`, `Enter`, `F5`… */
  key: string;
}

/** Apple keyboards use Cmd, others Ctrl. False where there is no browser. */
export const APPLE_PLATFORM = /Mac|iPhone|iPad/.test(globalThis.navigator?.userAgent ?? '');

const CODE_KEYS: Readonly<Record<string, string>> = {
  BracketLeft: '[',
  BracketRight: ']',
  Comma: ',',
  Period: '.',
  Slash: '/',
  Semicolon: ';',
  Quote: "'",
  Backslash: '\\',
  Minus: '-',
  Equal: '=',
  Backquote: '`',
};

const NAMED_KEYS: Readonly<Record<string, string>> = {
  ArrowLeft: 'Left',
  ArrowRight: 'Right',
  ArrowUp: 'Up',
  ArrowDown: 'Down',
  Escape: 'Escape',
  Enter: 'Enter',
  Tab: 'Tab',
  ' ': 'Space',
  Backspace: 'Backspace',
  Delete: 'Delete',
  Home: 'Home',
  End: 'End',
  PageUp: 'PageUp',
  PageDown: 'PageDown',
};

const PUNCTUATION = new Set(Object.values(CODE_KEYS));
const MODIFIER_KEYS = new Set(['Shift', 'Control', 'Alt', 'Meta', 'CapsLock', 'Fn', 'OS']);

/**
 * With Option or Alt, the digit row and Alt+W go by their place on the keyboard: Option+1 types `¡`
 * or, on some layouts, a letter. Alt with the number pad types a character by its code on Windows.
 */
function altKeyByPlace(event: ChordKeyEvent): string | undefined {
  const [, kind, key] = /^(Digit|Numpad|Key)([A-Z0-9])$/.exec(event.code ?? '') ?? [];
  if (kind !== 'Key') return kind === 'Numpad' ? kind : key;
  const alone = !event.shiftKey && !event.ctrlKey && !event.metaKey;
  return alone && (key === 'W' || event.key.toUpperCase() === 'W') ? key : undefined;
}

/**
 * The key a press names, whatever Shift or Option made of it: a letter or digit as typed, so other
 * layouts keep their letters, and punctuation as typed, or by its physical key where Shift or
 * Option changed it or the layout has no such key there.
 */
export function chordKeyOf(event: ChordKeyEvent): string | null {
  if (MODIFIER_KEYS.has(event.key)) return null;
  const physical = event.altKey && altKeyByPlace(event);
  if (physical) return physical === 'Numpad' ? null : physical;
  if (/^[a-z0-9]$/i.test(event.key)) return event.key.toUpperCase();
  const code = event.code ?? '';
  const letter = /^Key([A-Z])$/.exec(code) ?? /^Digit([0-9])$/.exec(code);
  if (letter) return letter[1];
  if (!event.shiftKey && !event.altKey && PUNCTUATION.has(event.key)) return event.key;
  if (CODE_KEYS[code]) return CODE_KEYS[code];
  if (NAMED_KEYS[event.key]) return NAMED_KEYS[event.key];
  if (/^F([1-9]|1[0-2])$/.test(event.key)) return event.key;
  return PUNCTUATION.has(event.key) ? event.key : null;
}

function isChordKey(key: string): boolean {
  return (
    /^[A-Z0-9]$/.test(key) ||
    PUNCTUATION.has(key) ||
    Object.values(NAMED_KEYS).includes(key) ||
    /^F([1-9]|1[0-2])$/.test(key)
  );
}

/** A chord string, or null when it names no key or no modifier this module knows. */
export function parseChord(text: string): Chord | null {
  const parts = text.split('+');
  const key = parts.pop() ?? '';
  if (!isChordKey(key)) return null;
  const chord: Chord = { mod: false, ctrl: false, alt: false, shift: false, key };
  for (const part of parts) {
    if (part === 'Mod') chord.mod = true;
    else if (part === 'Ctrl') chord.ctrl = true;
    else if (part === 'Alt') chord.alt = true;
    else if (part === 'Shift') chord.shift = true;
    else return null;
  }
  return chord;
}

export function chordText(chord: Chord): string {
  return [
    chord.mod && 'Mod',
    chord.ctrl && 'Ctrl',
    chord.alt && 'Alt',
    chord.shift && 'Shift',
    chord.key,
  ]
    .filter(Boolean)
    .join('+');
}

/** Off a Mac the Control key is `Mod`, so `Ctrl+B` and `Mod+B` name one chord there. */
export function normalizeChord(text: string, mac: boolean): string | null {
  const chord = parseChord(text);
  if (!chord) return null;
  if (!mac && chord.ctrl) return chordText({ ...chord, mod: true, ctrl: false });
  return chordText(chord);
}

/** The chord a key press makes, for recording one. Null for a lone modifier or an unknown key. */
export function chordFromEvent(event: ChordKeyEvent, mac: boolean): string | null {
  const key = chordKeyOf(event);
  if (!key || typesWithAltGraph(event)) return null;
  const primary = mac ? event.metaKey : event.ctrlKey;
  // Off a Mac the Windows key is no shortcut modifier the browser lets a page use.
  if (!mac && event.metaKey) return null;
  return chordText({
    mod: Boolean(primary),
    ctrl: Boolean(mac && event.ctrlKey),
    alt: Boolean(event.altKey),
    shift: Boolean(event.shiftKey),
    key,
  });
}

/** Whether a press is exactly this chord: the same key and no modifier more or less. */
export function matchesChord(event: ChordKeyEvent, chord: Chord, mac: boolean): boolean {
  const primary = Boolean(mac ? event.metaKey : event.ctrlKey);
  const control = Boolean(mac ? event.ctrlKey : false);
  const meta = Boolean(!mac && event.metaKey);
  const ctrl = mac ? chord.ctrl : false;
  const mod = mac ? chord.mod : chord.mod || chord.ctrl;
  return (
    !typesWithAltGraph(event) &&
    primary === mod &&
    control === ctrl &&
    !meta &&
    Boolean(event.altKey) === chord.alt &&
    Boolean(event.shiftKey) === chord.shift &&
    chordKeyOf(event) === chord.key
  );
}

/** A chord uses Cmd or Ctrl, the keys that never type text. */
export function isCommandChord(chord: Chord): boolean {
  return chord.mod || chord.ctrl;
}

/**
 * Cmd+1…9, Cmd+W, Cmd+T, Cmd+N and Cmd+Q, and with Shift Cmd+W, Cmd+T and Cmd+N (Ctrl off a Mac):
 * a browser tab never sees them.
 */
export function isBrowserTabChord(chord: Chord): boolean {
  if (!chord.mod || chord.ctrl || chord.alt) return false;
  return (chord.shift ? /^[WTN]$/ : /^[1-9WTNQ]$/).test(chord.key);
}

const KEY_LABELS: Readonly<Record<string, string>> = { Escape: 'Esc' };

/** How a chord reads on this platform, such as `Cmd+Shift+B` or `Ctrl+Shift+B`. */
export function formatChord(text: string, mac: boolean): string {
  const chord = parseChord(text);
  if (!chord) return text;
  return [
    chord.mod && (mac ? 'Cmd' : 'Ctrl'),
    chord.ctrl && 'Ctrl',
    chord.alt && (mac ? 'Option' : 'Alt'),
    chord.shift && 'Shift',
    KEY_LABELS[chord.key] ?? chord.key,
  ]
    .filter(Boolean)
    .join('+');
}

const SYMBOLS = { mod: '⌘', ctrl: '⌃', alt: '⌥', shift: '⇧' } as const;

/** A chord as a compact hint: `⌘⇧B` on a Mac, `Ctrl+Shift+B` elsewhere. */
export function formatChordHint(text: string, mac: boolean): string {
  const chord = parseChord(text);
  if (!chord || !mac) return formatChord(text, mac);
  const modifiers = (['ctrl', 'alt', 'shift', 'mod'] as const).filter((name) => chord[name]);
  return `${modifiers.map((name) => SYMBOLS[name]).join('')}${KEY_LABELS[chord.key] ?? chord.key}`;
}
