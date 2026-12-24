export interface Principal {
  id: string;
  subject: PrincipalSubject;
  roles: RoleBinding[];
  /** Absent for the original identity; increments on explicit retired-id reuse. */
  generation?: number;
}

export type PrincipalSubject =
  | { type: 'person'; displayName: string }
  | { type: 'service'; displayName: string }
  | {
      type: 'node';
      displayName: string;
      machine: string;
      nativeOwnerPrincipalId?: string;
      /** A member's own machine (ADR-084): only its owner may use it. Set by enrollment alone. */
      registered?: true;
    };

/** One stored identity, exactly: a reused id is another person. */
export interface PrincipalRef {
  principalId: string;
  generation: number;
}

export interface RoleBinding {
  role: Role;
  scope: RoleScope;
  /** Who grants it. Absent for a grant made by hand; GitHub never grants `admin` (ADR-084). */
  source?: 'github';
}

/** From most to least authority; each role may also do everything a later one may (ADR-084). */
export const ROLES = ['admin', 'operator', 'member'] as const;
export type Role = (typeof ROLES)[number];

export function isRole(value: unknown): value is Role {
  return ROLES.some((role) => role === value);
}

export type RoleScope = { kind: 'global' };

/** Opaque session authentication reference. Authority is always resolved live. */
export type AuthenticationRef =
  | { kind: 'credential'; credentialId: string }
  | { kind: 'person-session'; sessionId: string; accessId: string };

/** The authenticated caller only. Never describes another principal. */
export interface SelfPrincipalSummary {
  id: string;
  /** Absent only on older gateways; such connections cannot open a persistent client store. */
  generation?: number;
  displayName: string;
  subjectKind: PrincipalSubject['type'];
  roles: RoleBinding[];
  /** The GitHub account this person linked, when the gateway offers GitHub sign-in. */
  github?: { login: string };
}

export interface CredentialSummary {
  id: string;
  principalId: string;
  displayName: string;
  origin: 'issued' | 'paired';
  createdAt: string;
  revokedAt: string | null;
}

export interface PrincipalCreateParams {
  subject: PrincipalSubject;
  roles: RoleBinding[];
}
export interface PrincipalCreateResult {
  principal: Principal;
}
export interface PrincipalReuseRetiredIdParams extends PrincipalCreateParams {
  principalId: string;
}
export interface PrincipalReuseRetiredIdResult extends PrincipalCreateResult {}
export interface PrincipalListParams {}
export interface PrincipalListResult {
  principals: Principal[];
}
export interface PrincipalBindNativeOwnerParams {
  nodePrincipalId: string;
  ownerPrincipalId: string;
}
export interface PrincipalBindNativeOwnerResult {
  principal: Principal;
}
export interface PrincipalGrantParams {
  principalId: string;
  role: Role;
  scope: RoleScope;
}
export interface PrincipalGrantResult {
  principal: Principal;
}
export interface PrincipalRevokeRoleParams extends PrincipalGrantParams {}
export interface PrincipalRevokeRoleResult {
  principal: Principal;
}
export interface PrincipalRetireParams {
  principalIds: string[];
}
export interface PrincipalRetireResult {
  principalIds: string[];
  credentialIds: string[];
}
export interface CredentialIssueParams {
  principalId: string;
  displayName: string;
}
export interface CredentialIssueResult {
  credential: CredentialSummary;
  secret: string;
  adminGrant?: { credential: CredentialSummary; secret: string };
  activationLatched?: boolean;
}
export interface CredentialListParams {
  includeRevoked?: boolean;
}
export interface CredentialListResult {
  credentials: CredentialSummary[];
}
export interface CredentialRevokeParams {
  credentialId: string;
}
export interface CredentialRevokeResult {
  credential: CredentialSummary;
}
