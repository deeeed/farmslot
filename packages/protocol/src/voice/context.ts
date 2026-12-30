import type { SlotStatus } from '../contracts/slots.js';
import type { NativeSessionInfo } from '../rpc/native-session.js';

import type { VoiceReplacement, VoiceTranscriptionContext } from './transcription.js';

export const VOICE_CONTEXT_MAX_KEYWORDS = 100;
const MAX_REPLACEMENTS = 100;
const MAX_PHRASE_CHARS = 80;
const MAX_HINT_CHARS = 300;
/** Together with the request's other headers this stays well under Node's 16 KB limit. */
const MAX_ENCODED_CHARS = 4_096;
const LANGUAGE_TAG = /^[a-z]{2,8}(?:-[a-z0-9]{2,8})?$/i;

function phrase(value: unknown, maxChars = MAX_PHRASE_CHARS): string {
  if (typeof value !== 'string') return '';
  // Control characters would end a line in a provider's prompt.

  const text = value.replace(/[\u0000-\u001f\u007f\s]+/g, ' ').trim();
  return text.length <= maxChars ? text : '';
}

const listOf = (value: unknown): readonly unknown[] => (Array.isArray(value) ? value : []);

/** Keeps the usable parts of a context from anywhere, within its limits. */
export function normalizeVoiceTranscriptionContext(value: unknown): VoiceTranscriptionContext {
  if (!value || typeof value !== 'object') return {};
  const raw = value as Record<keyof VoiceTranscriptionContext, unknown>;
  const language = phrase(raw.language);
  const keywords = [
    ...new Set(
      listOf(raw.keywords)
        .map((item) => phrase(item))
        .filter(Boolean),
    ),
  ].slice(0, VOICE_CONTEXT_MAX_KEYWORDS);
  const replacements = listOf(raw.replacements)
    .map((item): VoiceReplacement => {
      const pair = (item ?? {}) as Partial<Record<keyof VoiceReplacement, unknown>>;
      return { heard: phrase(pair.heard), written: phrase(pair.written) };
    })
    .filter(({ heard, written }) => heard && written)
    .slice(0, MAX_REPLACEMENTS);
  const contextHint = phrase(raw.contextHint, MAX_HINT_CHARS);
  return {
    ...(LANGUAGE_TAG.test(language) ? { language } : {}),
    ...(keywords.length ? { keywords } : {}),
    ...(replacements.length ? { replacements } : {}),
    ...(contextHint ? { contextHint } : {}),
  };
}

/**
 * The endpoint's `context` query value. A query, because the gateway lets a page of another origin,
 * Farmslot Desktop among them, send no header of its own. The last keywords go when it is too long.
 */
export function encodeVoiceTranscriptionContext(context: VoiceTranscriptionContext): string {
  let kept = normalizeVoiceTranscriptionContext(context);
  for (;;) {
    if (!Object.keys(kept).length) return '';
    const encoded = encodeURIComponent(JSON.stringify(kept));
    if (encoded.length <= MAX_ENCODED_CHARS) return encoded;
    const { keywords = [], replacements: _dropped, ...rest } = kept;
    const fewer = keywords.slice(0, Math.floor(keywords.length / 2));
    kept = fewer.length ? { ...rest, keywords: fewer } : rest;
  }
}

export function decodeVoiceTranscriptionContext(
  value: string | null | undefined,
): VoiceTranscriptionContext {
  if (!value || value.length > MAX_ENCODED_CHARS) return {};
  try {
    return normalizeVoiceTranscriptionContext(JSON.parse(value));
  } catch {
    return {}; // A context only helps recognition: a broken one must not lose the recording.
  }
}

export interface VoiceSessionFacts {
  /** `owner/name`, or a name. */
  repos?: readonly (string | null | undefined)[];
  branch?: string | null;
  /** The conversation's own name, such as its lane. */
  name?: string | null;
  project?: string | null;
  nodes?: readonly (string | null | undefined)[];
  slots?: readonly (string | null | undefined)[];
  prNumbers?: readonly number[];
  language?: string;
}

/** The names of a conversation that the speaker is likely to say. */
export function voiceContextForSession(facts: VoiceSessionFacts): VoiceTranscriptionContext {
  const repos = (facts.repos ?? []).flatMap((repo) => repo?.split('/').pop() ?? []);
  const name = facts.name?.trim() ?? '';
  // A title of several words is a sentence, not a name to write as it is.
  const isIdentifier = Boolean(name) && !/\s/.test(name);
  const about = [
    repos[0] && `repository ${repos[0]}`,
    facts.branch && `branch ${facts.branch}`,
    name && `task ${name}`,
  ].filter(Boolean);
  return normalizeVoiceTranscriptionContext({
    language: facts.language,
    keywords: [
      ...repos,
      facts.project,
      facts.branch,
      isIdentifier ? name : null,
      ...(facts.prNumbers ?? []).map((number) => `PR #${number}`),
      ...(facts.nodes ?? []).filter((node) => node !== 'local'),
      ...(facts.slots ?? []),
    ],
    contextHint: about.length ? `Instructions for a coding agent, ${about.join(', ')}.` : '',
  });
}

type ConversationSession = Pick<
  NativeSessionInfo,
  'name' | 'workLinks' | 'cwdGit' | 'secondaryRepos' | 'executionNodeId'
>;

/** What Companion and Command Center know of a conversation, or of one that is about to start. */
export function voiceContextForConversation(
  session: ConversationSession | undefined,
  slots: readonly Pick<SlotStatus, 'slot' | 'machine'>[] = [],
): VoiceTranscriptionContext {
  const links = session?.workLinks;
  // The conversation's own node first: a long list is cut at its end.
  return voiceContextForSession({
    repos: [links?.repo ?? session?.cwdGit?.repo, ...(session?.secondaryRepos ?? [])],
    branch: links?.branch ?? session?.cwdGit?.branch,
    name: session?.name,
    project: links?.project,
    prNumbers: links?.prs.map((pr) => pr.number),
    nodes: [session?.executionNodeId, ...slots.map(({ machine }) => machine)],
    slots: slots.map(({ slot }) => slot),
  });
}
