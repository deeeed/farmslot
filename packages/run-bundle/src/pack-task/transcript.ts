// One opt-in runner transcript. Only the named file is read; nothing searches for one.
import { readFileSync, statSync } from 'node:fs';

import { isRecord, type RunBundleTranscriptRunner } from '@farmslot/protocol';

import {
  decodeText,
  isPrivateName,
  type PackTaskScrubber,
  parseJson,
  refusePack,
} from './types.js';

/** The gateway's session archive limit. */
export const TRANSCRIPT_MAX_BYTES = 32 * 1024 * 1024;
export const TRANSCRIPT_SESSION_KEY = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;

/** The runner and session id, from the structured records each runner writes. */
function identifySession(
  records: readonly Record<string, unknown>[],
): { runner: RunBundleTranscriptRunner; sessionId: unknown } | undefined {
  const first = records[0];
  if (first?.type === 'session_meta' && isRecord(first.payload))
    return { runner: 'codex', sessionId: first.payload.id };
  if (first?.type === 'session' && typeof first.version === 'number')
    return { runner: 'pi', sessionId: first.id };
  // A resumed Claude session can start with turns copied from the earlier one: the last turn's
  // id is the file's own.
  const turn = [...records]
    .reverse()
    .find(
      (record) =>
        (record.type === 'user' || record.type === 'assistant') &&
        isRecord(record.message) &&
        typeof record.sessionId === 'string',
    );
  return turn && { runner: 'claude', sessionId: turn.sessionId };
}

export function readTranscript(
  file: string,
  scrubber: PackTaskScrubber,
  replacePaths: (text: string) => string,
): { runner: RunBundleTranscriptRunner; sessionKey: string; text: string } {
  const tooLarge = () => refusePack('the transcript is larger than 32 MiB.');
  const stats = statSync(file, { throwIfNoEntry: false });
  if (!stats?.isFile()) refusePack('--transcript does not name a file.');
  if (stats.size > TRANSCRIPT_MAX_BYTES) tooLarge();
  const raw = decodeText(readFileSync(file));
  if (raw === undefined) refusePack('the transcript is not UTF-8 text.');
  const records = raw.split('\n').flatMap((line, index) => {
    if (!line.trim()) return [];
    const record = parseJson(line);
    if (!isRecord(record)) refusePack(`transcript line ${index + 1} is not a JSON object.`);
    return [record];
  });
  const session = identifySession(records);
  if (!session) refusePack('the transcript is not a Claude, Codex or Pi session.');
  const { runner, sessionId } = session;
  if (
    typeof sessionId !== 'string' ||
    !TRANSCRIPT_SESSION_KEY.test(sessionId) ||
    isPrivateName(scrubber, sessionId)
  )
    refusePack('the transcript has no usable session id.');
  const { text, refused } = scrubber.text(replacePaths(raw), 'jsonl');
  if (refused) refusePack(`the transcript matches ${refused}.`);
  if (Buffer.byteLength(text) > TRANSCRIPT_MAX_BYTES) tooLarge();
  return { runner, sessionKey: sessionId, text };
}
