// One pass over a transcript that writes the names of its context as they are written, the same on
// the gateway, a phone and in a browser. It is deterministic, takes well under a millisecond, and
// leaves text it has already corrected as it is.
import type { VoiceReplacement, VoiceTranscriptionContext } from './transcription.js';

const BUILT_IN_REPLACEMENTS: readonly VoiceReplacement[] = [
  { heard: 'farm slot', written: 'Farmslot' },
  { heard: 'farms lot', written: 'Farmslot' },
  { heard: 'git hub', written: 'GitHub' },
  { heard: 'work tree', written: 'worktree' },
  { heard: 'work trees', written: 'worktrees' },
  { heard: 't mux', written: 'tmux' },
  { heard: 'tee mux', written: 'tmux' },
];

const DIGIT_WORDS = 'zero one two three four five six seven eight nine'.split(' ');
const DIGITS = new Map(DIGIT_WORDS.map((word, digit) => [word, String(digit)]));

const WORD = /[\p{L}\p{N}]+/gu;
/** What may stand between the words of one name. A sentence end or a comma may not. */
const NAME_GAP = /^(?: | ?#|[-_/.:])$/;
/** A name of one word can be heard as several. */
const EXTRA_WORDS = 2;
const MAX_WORDS = 16;
/** Shorter names sound like too many other words. */
const MIN_PHONETIC_KEY = 5;
const MIN_JOINED_CHARS = 6;

interface Word {
  start: number;
  end: number;
  lower: string;
  /** With a spoken digit as a digit. */
  plain: string;
}

function wordsOf(text: string): Word[] {
  const words: Word[] = [];
  for (const match of text.matchAll(WORD)) {
    const lower = match[0].toLowerCase();
    words.push({
      start: match.index,
      end: match.index + match[0].length,
      lower,
      plain: DIGITS.get(lower) ?? lower,
    });
  }
  return words;
}

/** The consonants of a word as they sound, so that `mack` and `mac` are the same. */
function soundOf(plain: string): string {
  return plain
    .replace(/ph/g, 'f')
    .replace(/c(?=[eiy])/g, 's')
    .replace(/ck|[cq]/g, 'k')
    .replace(/x/g, 'ks')
    .replace(/z/g, 's')
    .replace(/(\D)\1+/g, '$1')
    .replace(/[aeiou]/g, '');
}

/** Whether `a` becomes `b` with at most `limit` letters added, dropped or changed. */
function withinEdits(a: string, b: string, limit: number): boolean {
  if (Math.abs(a.length - b.length) > limit) return false;
  let previous = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i += 1) {
    const row = [i];
    for (let j = 1; j <= b.length; j += 1) {
      const change = previous[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1);
      row.push(Math.min(change, previous[j]! + 1, row[j - 1]! + 1));
    }
    previous = row;
  }
  return previous[b.length]! <= limit;
}

interface Name {
  written: string;
  plain: string;
  /** Matches one word too, to correct its capitals. */
  single: boolean;
}

/**
 * How a keyword is recognized, or null when correcting it would harm ordinary sentences: `fix/login`
 * must not take the place of "fix login".
 */
function nameOf(keyword: string): Name | null {
  const words = wordsOf(keyword);
  const plain = words.map((word) => word.plain).join('');
  if (!/\p{L}/u.test(plain)) return null;
  const name = { written: keyword, plain, single: true };
  if (/\d/.test(plain)) return plain.length >= 3 ? name : null;
  if (words.length >= 3) return name;
  if (words.length === 2) return null;
  if (/^.+\p{Lu}/u.test(keyword) && plain.length >= 4) return name;
  return plain.length >= MIN_JOINED_CHARS ? { ...name, single: false } : null;
}

export interface VoiceGlossary {
  apply(text: string): string;
}

/** Prepares the glossary of a context, which may then correct many transcripts. */
export function compileVoiceGlossary(context: VoiceTranscriptionContext = {}): VoiceGlossary {
  const phrases = new Map<string, string>();
  let mostWords = 1;
  for (const { heard, written } of [...BUILT_IN_REPLACEMENTS, ...(context.replacements ?? [])]) {
    const words = wordsOf(heard);
    if (!words.length) continue;
    phrases.set(words.map((word) => word.lower).join(' '), written);
    mostWords = Math.max(mostWords, words.length);
  }
  const names = new Map<string, Name>();
  const sounds = new Map<string, Name>();
  for (const keyword of context.keywords ?? []) {
    const name = nameOf(keyword);
    if (!name || names.has(name.plain)) continue;
    names.set(name.plain, name);
    const sound = soundOf(name.plain);
    if (sound.length >= MIN_PHONETIC_KEY && !sounds.has(sound)) sounds.set(sound, name);
    mostWords = Math.max(mostWords, wordsOf(keyword).length + EXTRA_WORDS);
  }
  mostWords = Math.min(mostWords, MAX_WORDS);

  const soundsLike = (plain: string, sound: string): Name | undefined => {
    const name = sounds.get(sound);
    return name &&
      name.plain[0] === plain[0] &&
      withinEdits(plain, name.plain, plain.length < 10 ? 1 : 2)
      ? name
      : undefined;
  };

  return {
    apply(text) {
      const words = wordsOf(text);
      const wordSounds = sounds.size ? words.map((word) => soundOf(word.plain)) : [];
      let result = '';
      let copied = 0;
      for (let first = 0; first < words.length; first += 1) {
        let spoken = '';
        let plain = '';
        let sound = '';
        let best: { last: number; written: string } | null = null;
        for (let last = first; last < words.length && last - first < mostWords; last += 1) {
          const word = words[last]!;
          if (last > first && !NAME_GAP.test(text.slice(words[last - 1]!.end, word.start))) break;
          spoken += last > first ? ` ${word.lower}` : word.lower;
          plain += word.plain;
          sound += wordSounds[last] ?? '';
          const spelled = names.get(plain);
          const name = spelled?.single || last > first ? spelled : undefined;
          const written =
            phrases.get(spoken) ??
            (name ?? (spelled ? undefined : soundsLike(plain, sound)))?.written;
          if (written) best = { last, written };
        }
        if (!best) continue;
        result += text.slice(copied, words[first]!.start) + best.written;
        copied = words[best.last]!.end;
        first = best.last;
      }
      return result + text.slice(copied);
    },
  };
}

/** Corrects one transcript. */
export function applyVoiceGlossary(text: string, context?: VoiceTranscriptionContext): string {
  return compileVoiceGlossary(context).apply(text);
}

/** Room for the prompt of a Whisper model, which reads 224 tokens of it. */
const MAX_PROMPT_CHARS = 600;

/** The context as the initial prompt of a model that takes one, such as Whisper. */
export function voiceContextPrompt({ contextHint, keywords }: VoiceTranscriptionContext): string {
  let prompt = contextHint ?? '';
  for (const keyword of keywords ?? []) {
    const next = prompt ? `${prompt}${prompt.endsWith('.') ? ' ' : ', '}${keyword}` : keyword;
    if (next.length > MAX_PROMPT_CHARS) break;
    prompt = next;
  }
  return prompt;
}
