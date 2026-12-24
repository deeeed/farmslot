// How a member's own machine joins the gateway (ADR-084 slice 4). A member sends typed values only:
// the gateway names the machine and writes its pool file.
import { isRecord } from '../recipe/common.js';
import type { PrincipalRef } from '../rpc/principal.js';

/** Who a registered machine belongs to and what it may take. Only the gateway writes it. */
export interface PoolRegistration {
  nodePrincipalId: string;
  owner: PrincipalRef;
  state: 'pending' | 'active' | 'draining' | 'suspended';
  lease: {
    audience: 'owner' | 'org';
    projects: string[];
    work: Array<'qa'>;
    maxConcurrentRuns: number;
  };
}

/** A checkout on the machine that its owner wants to offer later. */
export interface NodeEnrollmentCheckout {
  project: string;
  path: string;
}

export type NodeEnrollmentOs = 'darwin' | 'linux';

export interface NodeEnrollmentCreateParams {
  /** The address the machine will dial. */
  gatewayUrl: string;
  /** The machine is named `<GitHub login>-<label>`. */
  label: string;
  checkouts?: NodeEnrollmentCheckout[];
}

export interface NodeEnrollmentCreateResult {
  /** One use, and it lives ten minutes. */
  code: string;
  machine: string;
  url: string;
  expiresAt: string;
}

export interface NodeEnrollmentRedeemParams {
  code: string;
  os: NodeEnrollmentOs;
  /** The machine's own home folder: only it knows what `~/` means in a checkout path. */
  homeDir: string;
}

/** Everything a machine needs to connect as itself. The gateway returns the credential once. */
export interface NodeEnrollmentGrant {
  machine: string;
  credential: string;
  ownerPrincipalId: string;
  nodeLink: true;
}

/** `joining` until the machine first connects, then `pending` until an administrator answers. */
export type NodeEnrollmentState = 'joining' | 'pending' | 'active' | 'suspended';

export interface NodeEnrollment {
  machine: string;
  state: NodeEnrollmentState;
  owner: PrincipalRef & { login: string };
  os: NodeEnrollmentOs;
  checkouts: NodeEnrollmentCheckout[];
  requestedAt: string;
  online: boolean;
  /** What the waiting machine last reported. */
  runtimeVersion?: string;
  lastSeenAt?: string;
}

export interface NodeEnrollmentListResult {
  enrollments: NodeEnrollment[];
}

export interface NodeEnrollmentDecisionParams {
  machine: string;
}

export interface NodeEnrollmentDecisionResult {
  machine: string;
}

export const NODE_ENROLLMENT_MAX_CHECKOUTS = 10;

const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/u;
const PROJECT = /^[a-z0-9][a-z0-9._-]{0,99}$/iu;
/** Characters a shell reads as themselves: a checkout path ends up in shell commands. */
const CHECKOUT_PATH = /^(?:~|\/)[A-Za-z0-9._@+/-]{1,400}$/u;

export function isNodeEnrollmentLabel(value: unknown): value is string {
  return typeof value === 'string' && LABEL.test(value);
}

export function isNodeEnrollmentCheckout(value: unknown): value is NodeEnrollmentCheckout {
  return (
    isRecord(value) &&
    Object.keys(value).every((key) => key === 'project' || key === 'path') &&
    typeof value.project === 'string' &&
    PROJECT.test(value.project) &&
    typeof value.path === 'string' &&
    CHECKOUT_PATH.test(value.path) &&
    (value.path.startsWith('/') || value.path.startsWith('~/')) &&
    !value.path.split('/').includes('..')
  );
}

export function isNodeEnrollmentCreateParams(value: unknown): value is NodeEnrollmentCreateParams {
  return (
    isRecord(value) &&
    Object.keys(value).every((key) => ['gatewayUrl', 'label', 'checkouts'].includes(key)) &&
    typeof value.gatewayUrl === 'string' &&
    isNodeEnrollmentLabel(value.label) &&
    (value.checkouts === undefined ||
      (Array.isArray(value.checkouts) &&
        value.checkouts.length <= NODE_ENROLLMENT_MAX_CHECKOUTS &&
        value.checkouts.every(isNodeEnrollmentCheckout) &&
        new Set(value.checkouts.map(({ path }) => path)).size === value.checkouts.length))
  );
}

export function isNodeEnrollmentRedeemParams(value: unknown): value is NodeEnrollmentRedeemParams {
  return (
    isRecord(value) &&
    typeof value.code === 'string' &&
    (value.os === 'darwin' || value.os === 'linux') &&
    typeof value.homeDir === 'string' &&
    value.homeDir.startsWith('/') &&
    CHECKOUT_PATH.test(value.homeDir) &&
    !value.homeDir.split('/').includes('..')
  );
}

/** Refuses an answer with any missing field: a node without a name would use its hostname. */
export function parseNodeEnrollmentGrant(value: unknown): NodeEnrollmentGrant | null {
  if (!isRecord(value)) return null;
  const { machine, credential, ownerPrincipalId, nodeLink } = value;
  if (
    typeof machine !== 'string' ||
    !/^[a-z0-9][a-z0-9-]*$/u.test(machine) ||
    typeof credential !== 'string' ||
    !/^\S+$/u.test(credential) ||
    typeof ownerPrincipalId !== 'string' ||
    !ownerPrincipalId.trim() ||
    nodeLink !== true
  )
    return null;
  return { machine, credential, ownerPrincipalId, nodeLink };
}

export function isNodeEnrollmentDecisionParams(
  value: unknown,
): value is NodeEnrollmentDecisionParams {
  return (
    isRecord(value) &&
    Object.keys(value).every((key) => key === 'machine') &&
    typeof value.machine === 'string' &&
    value.machine !== ''
  );
}
