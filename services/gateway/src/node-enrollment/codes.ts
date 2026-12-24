// `node.enrollment.create`: a member method, so it reads memory and nothing else (ADR-084).
import {
  isNodeEnrollmentCreateParams,
  type NodeEnrollmentCheckout,
  type NodeEnrollmentCreateResult,
  type Principal,
} from '@farmslot/protocol';

import { GatewayMethodError } from '../core/method-error.js';
import { issuePairing } from '../fleet/pairing-codes.js';
import { memberReader } from '../member/readers.js';

import { liveEnrollment } from './records.js';

const CODE_SECONDS = 600;

export interface EnrollmentRequest {
  machine: string;
  login: string;
  checkouts: NodeEnrollmentCheckout[];
  expiresAtMs: number;
}

/** What each unredeemed code asked for. Like the codes, a restart drops it. */
const requests = new Map<string, EnrollmentRequest>();

/** Lowercase letters, digits and hyphens: one spelling for each name that is compared or stored. */
export function enrolledMachineName(login: string, label: string): string {
  return `${login.toLowerCase().replace(/[^a-z0-9-]/gu, '-')}-${label}`;
}

export function createNodeEnrollment(
  value: unknown,
  caller: Principal,
): NodeEnrollmentCreateResult {
  if (!isNodeEnrollmentCreateParams(value))
    throw new GatewayMethodError(
      'INVALID_PARAMS',
      'Name the machine with lowercase letters, digits and hyphens. Each checkout needs a project and a plain absolute or ~/ path without spaces. The gateway writes the machine configuration itself.',
    );
  const github = memberReader(caller)?.github;
  if (caller.subject.type !== 'person' || !github)
    throw new GatewayMethodError(
      'GITHUB_ACCOUNT_REQUIRED',
      'Only a person with a linked GitHub account can add a machine.',
    );
  if ((caller.generation ?? 0) !== 0)
    throw new GatewayMethodError(
      'AUTH_FORBIDDEN',
      'This account replaces an earlier one with the same id, so it cannot own a machine.',
    );
  const machine = enrolledMachineName(github.login, value.label);
  const existing = liveEnrollment({ machine });
  if (existing && !(existing.state === 'joining' && existing.owner.principalId === caller.id))
    throw new GatewayMethodError(
      'MACHINE_NAME_TAKEN',
      `${machine} already exists. Choose another name.`,
    );
  const pairing = issuePairing(
    { gatewayUrl: value.gatewayUrl, profileName: machine, ttlSeconds: CODE_SECONDS },
    { kind: 'node-enrollment', ownerPrincipalId: caller.id, ownerGeneration: 0 },
    0,
  );
  const now = Date.now();
  for (const [code, request] of requests) if (request.expiresAtMs <= now) requests.delete(code);
  requests.set(pairing.code, {
    machine,
    login: github.login,
    checkouts: value.checkouts ?? [],
    expiresAtMs: Date.parse(pairing.expiresAt),
  });
  return { code: pairing.code, machine, url: pairing.url, expiresAt: pairing.expiresAt };
}

/** The code works once, whatever happens next. */
export function takeEnrollmentRequest(code: string): EnrollmentRequest | undefined {
  const request = requests.get(code);
  requests.delete(code);
  return request;
}
