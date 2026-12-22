import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';

import type { RunnerSessionArchiveRef } from '@farmslot/protocol';

import {
  confinedArchiveTranscript,
  SESSION_ARCHIVE_MAX_BYTES,
} from '../runners/session-archive.js';

/** A captured session's whole transcript, checked against the digest recorded at capture. */
export async function readCapturedTranscript(
  runId: string,
  contextId: string,
  archive: RunnerSessionArchiveRef,
): Promise<string> {
  const file = await confinedArchiveTranscript(runId, contextId, archive);
  if (!file) throw new Error('The retained worker transcript is missing.');
  const bytes = await readFile(file);
  if (
    bytes.length > SESSION_ARCHIVE_MAX_BYTES ||
    createHash('sha256').update(bytes).digest('hex') !== archive.sha256
  )
    throw new Error('The retained worker transcript changed after capture.');
  return bytes.toString('utf8');
}
