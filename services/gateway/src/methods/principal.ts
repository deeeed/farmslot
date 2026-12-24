import {
  type CredentialIssueParams,
  type CredentialIssueResult,
  type CredentialListParams,
  type CredentialListResult,
  type CredentialRevokeParams,
  type CredentialRevokeResult,
  type CredentialSummary,
  isRole,
  type PrincipalBindNativeOwnerParams,
  type PrincipalBindNativeOwnerResult,
  type PrincipalCreateParams,
  type PrincipalCreateResult,
  type PrincipalGrantParams,
  type PrincipalGrantResult,
  type PrincipalListResult,
  type PrincipalRetireParams,
  type PrincipalRetireResult,
  type PrincipalReuseRetiredIdParams,
  type PrincipalReuseRetiredIdResult,
  type PrincipalRevokeRoleParams,
  type PrincipalRevokeRoleResult,
  type PrincipalSubject,
  type Role,
  type RoleBinding,
  ROLES,
  type RoleScope,
} from '@farmslot/protocol';

import { GatewayInternalError, GatewayMethodError } from '../core/method-error.js';
import type { GatewayAuthRuntime } from '../security/auth.js';
import {
  type CredentialRecord,
  CredentialStoreRefusalError,
} from '../security/credential-store.js';
import { requireGenerationZeroOwner } from '../security/native-node.js';

export function principalCreate(
  params: PrincipalCreateParams,
  runtime: GatewayAuthRuntime,
): PrincipalCreateResult {
  const subject = validateSubject(params?.subject);
  const roles = validateRoles(params?.roles);
  assertGenerationZeroNativeOwner(runtime, subject);
  return { principal: translateWriterError(() => runtime.writer.createPrincipal(subject, roles)) };
}

/** A node's native owner is never a replacement identity at a reused id. */
function assertGenerationZeroNativeOwner(
  runtime: GatewayAuthRuntime,
  subject: PrincipalSubject | { nativeOwnerPrincipalId: string },
): void {
  if ('nativeOwnerPrincipalId' in subject && subject.nativeOwnerPrincipalId)
    requireGenerationZeroOwner(subject.nativeOwnerPrincipalId, runtime.store.snapshot().principals);
}

export function principalList(runtime: GatewayAuthRuntime): PrincipalListResult {
  return { principals: structuredClone(runtime.store.snapshot().principals) };
}

export function principalReuseRetiredId(
  params: PrincipalReuseRetiredIdParams,
  runtime: GatewayAuthRuntime,
): PrincipalReuseRetiredIdResult {
  validatePrincipalId(params?.principalId);
  const subject = validateSubject(params?.subject);
  const roles = validateRoles(params?.roles);
  assertGenerationZeroNativeOwner(runtime, subject);
  return {
    principal: translateWriterError(() =>
      runtime.writer.createPrincipal(subject, roles, params.principalId, { reuseRetiredId: true }),
    ),
  };
}

export function principalBindNativeOwner(
  params: PrincipalBindNativeOwnerParams,
  runtime: GatewayAuthRuntime,
): PrincipalBindNativeOwnerResult {
  validatePrincipalId(params?.nodePrincipalId);
  validatePrincipalId(params?.ownerPrincipalId);
  assertGenerationZeroNativeOwner(runtime, { nativeOwnerPrincipalId: params.ownerPrincipalId });
  return {
    principal: translateWriterError(() =>
      runtime.writer.bindNativeOwner(params.nodePrincipalId, params.ownerPrincipalId),
    ),
  };
}

export function principalGrant(
  params: PrincipalGrantParams,
  runtime: GatewayAuthRuntime,
): PrincipalGrantResult {
  validatePrincipalId(params?.principalId);
  validateRole(params?.role);
  validateScope(params?.scope);
  return {
    principal: translateWriterError(() =>
      runtime.writer.grantRole(params.principalId, params.role, params.scope),
    ),
  };
}

export function principalRevokeRole(
  params: PrincipalRevokeRoleParams,
  runtime: GatewayAuthRuntime,
): PrincipalRevokeRoleResult {
  validatePrincipalId(params?.principalId);
  validateRole(params?.role);
  validateScope(params?.scope);
  return {
    principal: translateWriterError(() =>
      runtime.writer.revokeRole(params.principalId, params.role, params.scope),
    ),
  };
}

export function principalRetire(
  params: PrincipalRetireParams,
  runtime: GatewayAuthRuntime,
): PrincipalRetireResult {
  if (!Array.isArray(params?.principalIds) || params.principalIds.length === 0)
    throw invalid('principal.retire requires principalIds');
  params.principalIds.forEach(validatePrincipalId);
  return translateWriterError(() => runtime.writer.retirePrincipals(params.principalIds));
}

export function credentialIssue(
  params: CredentialIssueParams,
  runtime: GatewayAuthRuntime,
): CredentialIssueResult {
  validatePrincipalId(params?.principalId);
  if (typeof params?.displayName !== 'string' || !params.displayName.trim()) {
    throw invalid('credential.issue requires displayName');
  }
  const issue = translateWriterError(() =>
    runtime.writer.issueCredential(params.principalId, params.displayName.trim()),
  );
  return {
    credential: credentialSummary(issue.record),
    secret: issue.secret,
    activationLatched: issue.activationLatched,
    ...(issue.adminGrant
      ? {
          adminGrant: {
            credential: credentialSummary(issue.adminGrant.record),
            secret: issue.adminGrant.secret,
          },
        }
      : {}),
  };
}

export function credentialList(
  params: CredentialListParams,
  runtime: GatewayAuthRuntime,
): CredentialListResult {
  if (params?.includeRevoked !== undefined && typeof params.includeRevoked !== 'boolean') {
    throw invalid('credential.list includeRevoked must be boolean');
  }
  return {
    credentials: runtime.store
      .snapshot()
      .credentials.filter((record) => params?.includeRevoked === true || record.revokedAt === null)
      .map(credentialSummary),
  };
}

export function credentialRevoke(
  params: CredentialRevokeParams,
  runtime: GatewayAuthRuntime,
): CredentialRevokeResult {
  if (typeof params?.credentialId !== 'string' || !params.credentialId) {
    throw invalid('credential.revoke requires credentialId');
  }
  return {
    credential: credentialSummary(
      translateWriterError(() => runtime.writer.revokeCredential(params.credentialId)),
    ),
  };
}

export function credentialSummary(record: CredentialRecord): CredentialSummary {
  return {
    id: record.id,
    principalId: record.principalId,
    displayName: record.displayName,
    origin: record.origin,
    createdAt: record.createdAt,
    revokedAt: record.revokedAt,
  };
}

function validateSubject(value: unknown): PrincipalSubject {
  if (typeof value !== 'object' || value === null) throw invalid('subject is required');
  const subject = value as Record<string, unknown>;
  if (typeof subject.displayName !== 'string' || !subject.displayName.trim()) {
    throw invalid('subject.displayName is required');
  }
  if (subject.type === 'person' || subject.type === 'service') {
    return { type: subject.type, displayName: subject.displayName.trim() };
  }
  if (subject.type === 'node' && typeof subject.machine === 'string' && subject.machine.trim()) {
    if (subject.nativeOwnerPrincipalId !== undefined)
      validatePrincipalId(subject.nativeOwnerPrincipalId);
    return {
      type: 'node',
      displayName: subject.displayName.trim(),
      machine: subject.machine.trim(),
      ...(typeof subject.nativeOwnerPrincipalId === 'string'
        ? { nativeOwnerPrincipalId: subject.nativeOwnerPrincipalId }
        : {}),
    };
  }
  throw invalid('subject.type must be person, service, or node (with machine)');
}

function validateRoles(value: unknown): RoleBinding[] {
  if (!Array.isArray(value)) throw invalid('roles is required and must be an array');
  return value.map((binding) => {
    if (typeof binding !== 'object' || binding === null) throw invalid('invalid role binding');
    const candidate = binding as Record<string, unknown>;
    validateRole(candidate.role);
    validateScope(candidate.scope);
    return { role: candidate.role, scope: candidate.scope };
  });
}

function validateRole(value: unknown): asserts value is Role {
  if (!isRole(value)) throw invalid(`role must be one of: ${ROLES.join(', ')}`);
}

function validateScope(value: unknown): asserts value is RoleScope {
  if (typeof value !== 'object' || value === null || (value as RoleScope).kind !== 'global') {
    throw invalid('scope is required and must be { kind: global }');
  }
}

function validatePrincipalId(value: unknown): asserts value is string {
  if (typeof value !== 'string' || !value) throw invalid('principalId is required');
}

function translateWriterError<T>(fn: () => T): T {
  try {
    return fn();
  } catch (error) {
    if (!(error instanceof CredentialStoreRefusalError)) {
      throw new GatewayInternalError('Credential store operation failed', error);
    }
    if (error.diagnostic) console.error(`[credential-store] ${error.diagnostic}`);
    const message = error.message;
    const [headline, ...rest] = message.split('\nNext:');
    throw new GatewayMethodError('CREDENTIAL_STORE_REFUSED', headline, {
      ...(rest.length ? { userAction: rest.join('\nNext:').trim() } : {}),
    });
  }
}

function invalid(message: string): GatewayMethodError {
  return new GatewayMethodError('INVALID_PARAMS', message);
}
