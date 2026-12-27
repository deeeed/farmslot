// Parses the line comments a review writes beside its report.
import path from 'node:path';

import { isRecord, type ReviewLineComment } from '@farmslot/protocol';

/** Validate and normalize skill review line comments. */
export function parseSkillReviewLineComments(
  comments: unknown,
  within: (root: string, candidate: string) => boolean,
  invalid: (message: string) => Error,
): ReviewLineComment[] {
  const entries = isRecord(comments) ? comments.comments : undefined;
  if (!Array.isArray(entries)) throw invalid('Review skill line comments need a comments array');
  return entries.map((entry): ReviewLineComment => {
    if (
      !isRecord(entry) ||
      typeof entry.path !== 'string' ||
      path.posix.isAbsolute(entry.path) ||
      !within('.', entry.path) ||
      typeof entry.line !== 'number' ||
      !Number.isSafeInteger(entry.line) ||
      entry.line < 1 ||
      typeof entry.body !== 'string' ||
      !entry.body.trim() ||
      typeof entry.severity !== 'string'
    )
      throw invalid(
        'Each review skill line comment needs a source-relative path, a line, a body and a severity',
      );
    return { path: entry.path, line: entry.line, body: entry.body, severity: entry.severity };
  });
}
