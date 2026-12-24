// Where held review requests are kept. `writeHeldRequests` is the one write a member method may
// reach; the authorization conformance check reads this function and refuses it when the caller's
// data could choose the path.
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

import Ajv from 'ajv';

import { farmslotRoot } from '../projects/repo-root.js';

import type { HeldRequestRecord } from './held-requests.js';

/** Chosen once at start-up, so that a member's request looks at no other file. */
let file: string | undefined;

interface HeldRequestFile {
  version: 1;
  requests: HeldRequestRecord[];
}

const text = { type: 'string', minLength: 1 };
const count = { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER };
const validate = new Ajv().compile<HeldRequestFile>({
  type: 'object',
  additionalProperties: false,
  required: ['version', 'requests'],
  properties: {
    version: { const: 1 },
    requests: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: [
          ...[
            'id',
            'requestedBy',
            'repo',
            'repositoryId',
            'pr',
            'title',
            'headSha',
            'status',
            'createdAt',
          ],
        ],
        properties: {
          id: text,
          requestedBy: {
            type: 'object',
            additionalProperties: false,
            required: ['principalId', 'generation', 'login'],
            properties: { principalId: text, generation: count, login: text },
          },
          repo: text,
          repositoryId: { ...count, minimum: 1 },
          pr: { ...count, minimum: 1 },
          title: { type: 'string' },
          headSha: text,
          note: text,
          status: { enum: ['open', 'accepted', 'declined'] },
          createdAt: text,
          decidedAt: text,
          decidedByPrincipalId: text,
        },
      },
    },
  },
});

/** A file that cannot be read as requests stops the feature instead of losing what it holds. */
export function readHeldRequests(): HeldRequestRecord[] {
  file = resolve(farmslotRoot(), '.pr-review-requests.json');
  let source: string;
  try {
    source = readFileSync(file, 'utf8');
  } catch (error) {
    // Nobody has asked for a review on this gateway yet.
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return [];
    throw error;
  }
  const value: unknown = JSON.parse(source);
  if (!validate(value)) throw new Error(`${file} does not hold valid review requests.`);
  return value.requests;
}

export function writeHeldRequests(requests: readonly HeldRequestRecord[]): void {
  if (!file) throw new Error('Held review requests are not loaded.');
  writeFileSync(`${file}.tmp`, JSON.stringify({ version: 1, requests }), { mode: 0o600 });
  renameSync(`${file}.tmp`, file);
}
