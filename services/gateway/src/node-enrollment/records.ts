// Members' machines and where they stand (ADR-084 slice 4). Held in memory, saved on each change.
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

import Ajv from 'ajv';

import type { NodeEnrollmentCheckout, NodeEnrollmentOs } from '@farmslot/protocol';

import { farmslotRoot } from '../projects/repo-root.js';

export type EnrollmentEnd = 'refused' | 'revoked' | 'left' | 'expired' | 'incomplete';

export interface EnrollmentRecord {
  machine: string;
  owner: { principalId: string; generation: number; login: string };
  os: NodeEnrollmentOs;
  checkouts: NodeEnrollmentCheckout[];
  slotIds: string[];
  nodePrincipalId: string;
  credentialId: string;
  /** `joining`: the credential went out, and no machine has connected with it yet. */
  state: 'joining' | 'pending' | 'active' | 'ended';
  requestedAt: string;
  runtimeVersion?: string;
  approvedByPrincipalId?: string;
  endedAt?: string;
  endedBecause?: EnrollmentEnd;
}

const text = { type: 'string', minLength: 1 };
const validate = new Ajv().compile<{ version: 1; enrollments: EnrollmentRecord[] }>({
  type: 'object',
  additionalProperties: false,
  required: ['version', 'enrollments'],
  properties: {
    version: { const: 1 },
    enrollments: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: [
          ...['machine', 'owner', 'os', 'checkouts', 'slotIds', 'nodePrincipalId'],
          ...['credentialId', 'state', 'requestedAt'],
        ],
        properties: {
          machine: { type: 'string', pattern: '^[a-z0-9][a-z0-9-]*$' },
          owner: {
            type: 'object',
            additionalProperties: false,
            required: ['principalId', 'generation', 'login'],
            properties: {
              principalId: text,
              generation: { type: 'integer', minimum: 0 },
              login: text,
            },
          },
          os: { enum: ['darwin', 'linux'] },
          checkouts: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['project', 'path'],
              properties: { project: text, path: text },
            },
          },
          slotIds: { type: 'array', items: text },
          nodePrincipalId: text,
          credentialId: text,
          state: { enum: ['joining', 'pending', 'active', 'ended'] },
          requestedAt: text,
          runtimeVersion: text,
          approvedByPrincipalId: text,
          endedAt: text,
          endedBecause: { enum: ['refused', 'revoked', 'left', 'expired', 'incomplete'] },
        },
      },
    },
  },
});

/** Ended enrollments kept as a record of who had a machine here. */
const ENDED_KEPT = 200;

let file: string | undefined;
let records: readonly EnrollmentRecord[] = [];
/** Live records by machine and by node principal; a member's page looks one up per machine. */
let live = new Map<string, EnrollmentRecord>();

function hold(next: readonly EnrollmentRecord[]): void {
  records = next;
  live = new Map(
    next
      .filter(({ state }) => state !== 'ended')
      .flatMap((record) => [
        [`machine ${record.machine}`, record] as const,
        [`principal ${record.nodePrincipalId}`, record] as const,
      ]),
  );
}

/** A file that cannot be read as enrollments stops the start: guessing could keep a credential. */
export function loadEnrollmentRecords(): void {
  file = resolve(farmslotRoot(), '.node-enrollments.json');
  let source: string;
  try {
    source = readFileSync(file, 'utf8');
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
    // No machine has joined this gateway yet.
    hold([]);
    return;
  }
  const value: unknown = JSON.parse(source);
  if (!validate(value)) throw new Error(`${file} does not hold valid machine enrollments.`);
  hold(value.enrollments);
}

function save(next: readonly EnrollmentRecord[]): void {
  if (!file) throw new Error('Machine enrollments are not loaded.');
  const ended = next.filter(({ state }) => state === 'ended').slice(-ENDED_KEPT);
  const kept = next.filter((record) => record.state !== 'ended' || ended.includes(record));
  writeFileSync(`${file}.tmp`, JSON.stringify({ version: 1, enrollments: kept }), { mode: 0o600 });
  renameSync(`${file}.tmp`, file);
  hold(kept);
}

export function addEnrollment(record: EnrollmentRecord): void {
  save([...records, record]);
}

export function updateEnrollment(
  nodePrincipalId: string,
  change: Partial<EnrollmentRecord>,
): EnrollmentRecord {
  const current = records.find((record) => record.nodePrincipalId === nodePrincipalId);
  if (!current) throw new Error(`No enrollment holds node principal ${nodePrincipalId}`);
  const updated = { ...current, ...change };
  save(records.map((record) => (record === current ? updated : record)));
  return updated;
}

export function enrollmentRecords(): readonly EnrollmentRecord[] {
  return records;
}

export function liveEnrollments(): EnrollmentRecord[] {
  return records.filter(({ state }) => state !== 'ended');
}

export function liveEnrollment(
  match: { machine: string } | { nodePrincipalId: string },
): EnrollmentRecord | undefined {
  return live.get(
    'machine' in match ? `machine ${match.machine}` : `principal ${match.nodePrincipalId}`,
  );
}
