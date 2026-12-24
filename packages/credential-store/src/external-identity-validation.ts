import { isRecord, type Principal } from '@farmslot/protocol';

import { GITHUB_HOST, isGitHubTeamSlug } from './external-identities.js';
import { isGitHubAppKeySet } from './github-app-secrets.js';

const RECORD_ID = /^[a-f0-9]{32}$/u;
/** GitHub's own rule for user and organization logins, with room for managed-user suffixes. */
const LOGIN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/u;
const VERSION_3_FIELDS = ['organization', 'externalIdentities'] as const;

type Refuse = (detail: string) => never;

function positiveId(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function text(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function isoUtc(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const milliseconds = Date.parse(value);
  return Number.isFinite(milliseconds) && new Date(milliseconds).toISOString() === value;
}

function validOrganization(value: unknown): boolean {
  return (
    isRecord(value) &&
    value.host === GITHUB_HOST &&
    positiveId(value.id) &&
    typeof value.login === 'string' &&
    LOGIN.test(value.login) &&
    isoUtc(value.boundAt) &&
    isRecord(value.app) &&
    positiveId(value.app.id) &&
    positiveId(value.app.installationId) &&
    text(value.app.clientId) &&
    text(value.app.slug) &&
    isGitHubAppKeySet(value.app.keySet) &&
    text(value.publicOrigin) &&
    Array.isArray(value.returnTargets) &&
    value.returnTargets.every(text) &&
    (value.memberTeams === undefined ||
      (Array.isArray(value.memberTeams) &&
        value.memberTeams.length > 0 &&
        value.memberTeams.every(isGitHubTeamSlug)))
  );
}

function validIdentity(value: unknown): boolean {
  return (
    isRecord(value) &&
    typeof value.id === 'string' &&
    RECORD_ID.test(value.id) &&
    text(value.principalId) &&
    typeof value.principalGeneration === 'number' &&
    Number.isSafeInteger(value.principalGeneration) &&
    value.principalGeneration >= 0 &&
    value.host === GITHUB_HOST &&
    positiveId(value.userId) &&
    typeof value.login === 'string' &&
    LOGIN.test(value.login) &&
    isoUtc(value.linkedAt) &&
    isoUtc(value.lastCheckedAt) &&
    (value.status === 'active' ? value.suspendedAt === null : value.status === 'suspended') &&
    (value.suspendedAt === null || isoUtc(value.suspendedAt)) &&
    (value.status === 'active' || value.suspendedAt !== null)
  );
}

/** Version 3 state, and its absence from a version 2 store that an older gateway would half-read. */
export function validateGitHubIdentityState(
  store: Record<string, unknown>,
  principals: readonly Principal[],
  refuse: Refuse,
): void {
  if (store.schemaVersion !== 3) {
    const field = VERSION_3_FIELDS.find((name) => store[name] !== undefined);
    if (field) refuse(`${field} requires schemaVersion 3`);
    if (principals.some((principal) => principal.roles.some((binding) => binding.source)))
      refuse('a role binding source requires schemaVersion 3');
    if (principals.some(({ roles }) => roles.some((binding) => binding.role === 'member')))
      refuse('the member role requires schemaVersion 3');
    return;
  }
  if (!validOrganization(store.organization)) refuse('organization is invalid');
  const identities = store.externalIdentities;
  if (identities === undefined) return;
  if (!Array.isArray(identities)) refuse('externalIdentities must be an array');
  identities.forEach((record: unknown, index) => {
    if (!validIdentity(record)) refuse(`externalIdentities[${index}] is invalid`);
  });
  const unique = (key: (record: Record<string, unknown>) => string, detail: string) => {
    if (new Set(identities.map(key)).size !== identities.length) refuse(detail);
  };
  unique((record) => String(record.id), 'externalIdentities has a duplicate id');
  unique(
    (record) => `${String(record.host)}:${String(record.userId)}`,
    'externalIdentities links one GitHub account more than once',
  );
  unique(
    (record) => `${String(record.principalGeneration)}:${String(record.principalId)}`,
    'externalIdentities links one person more than once',
  );
}
