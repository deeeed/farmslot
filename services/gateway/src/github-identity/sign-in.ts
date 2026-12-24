// GitHub sign-in attempts and the one-use codes they end in (ADR-084). Both live in memory for
// minutes; a gateway restart drops them and the person starts again.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

import type { ConfirmedGitHubMember, GitHubOrganizationBinding } from '@farmslot/credential-store';
import {
  GITHUB_CALLBACK_PATH,
  GITHUB_CLI_RETURN_PATH,
  type GitHubReturn,
  type GitHubReturnError,
  gitHubReturnUrl,
  type GitHubSignInProof,
  type GitHubSignInStartParams,
  type GitHubSignInStartResult,
} from '@farmslot/protocol';

import { GatewayMethodError } from '../core/method-error.js';

import type { GitHubIdentityService } from './service.js';

const ATTEMPT_LIFETIME_MS = 10 * 60_000;
const CODE_LIFETIME_MS = 60_000;
const MAX_ATTEMPTS = 500;

export interface LinkingPerson {
  principalId: string;
  principalGeneration: number;
  sessionId: string;
}

interface Attempt {
  /** The verifier this gateway proves to GitHub; the client's own never reaches GitHub. */
  verifier: string;
  challenge: string;
  target: { url: string; loopback: boolean };
  linking?: LinkingPerson;
  expiresAt: number;
}

interface Handoff {
  challenge: string;
  member: ConfirmedGitHubMember;
  linking?: LinkingPerson;
  expiresAt: number;
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('base64url');
}

function sameText(left: string, right: string): boolean {
  return left.length === right.length && timingSafeEqual(Buffer.from(left), Buffer.from(right));
}

function dropExpired(records: Map<string, { expiresAt: number }>, now: number): void {
  for (const [key, record] of records) if (record.expiresAt <= now) records.delete(key);
}

/**
 * The page an attempt may return to: one the organization lists, compared whole, or the page the
 * CLI serves on this device. The gateway's origin check is not used; it also admits every
 * loopback page and development origin.
 */
export function resolveReturnTarget(
  value: string,
  organization: Pick<GitHubOrganizationBinding, 'returnTargets'>,
): { url: string; loopback: boolean } {
  if (organization.returnTargets.includes(value)) return { url: value, loopback: false };
  const url = URL.canParse(value) ? new URL(value) : undefined;
  if (
    url?.protocol === 'http:' &&
    url.hostname === '127.0.0.1' &&
    url.port !== '' &&
    value === `http://127.0.0.1:${url.port}${GITHUB_CLI_RETURN_PATH}`
  )
    return { url: value, loopback: true };
  throw new GatewayMethodError(
    'RETURN_TARGET_REFUSED',
    'This gateway does not send GitHub sign-ins back to this page. An administrator can add it with farmslot org init --return-target.',
  );
}

export class GitHubSignInAttempts {
  private readonly attempts = new Map<string, Attempt>();
  private readonly handoffs = new Map<string, Handoff>();

  constructor(
    private readonly service: GitHubIdentityService,
    private readonly now: () => number,
  ) {}

  start(params: GitHubSignInStartParams, linking?: LinkingPerson): GitHubSignInStartResult {
    const organization = this.service.requireOrganization();
    const target = resolveReturnTarget(params.returnTarget, organization);
    const now = this.now();
    dropExpired(this.attempts, now);
    if (this.attempts.size >= MAX_ATTEMPTS)
      throw new GatewayMethodError(
        'AUTH_RATE_LIMITED',
        'Too many GitHub sign-ins are open. Try again in a few minutes.',
      );
    const state = randomBytes(32).toString('base64url');
    const verifier = randomBytes(32).toString('base64url');
    const expiresAt = now + ATTEMPT_LIFETIME_MS;
    const authorizeUrl = this.service.api().authorizeUrl({
      state,
      challenge: sha256(verifier),
      redirectUri: callbackUrl(organization),
    });
    this.attempts.set(state, { verifier, challenge: params.challenge, target, linking, expiresAt });
    return { authorizeUrl, expiresAt: new Date(expiresAt).toISOString() };
  }

  /** Where to send the browser that came back from GitHub, or null for an unknown attempt. */
  async finish(query: URLSearchParams): Promise<string | null> {
    const state = query.get('state') ?? '';
    const attempt = this.attempts.get(state);
    this.attempts.delete(state);
    if (!attempt || attempt.expiresAt <= this.now()) return null;
    const reply = await this.reply(attempt, query);
    return gitHubReturnUrl(attempt.target.url, reply, attempt.target.loopback);
  }

  private async reply(attempt: Attempt, query: URLSearchParams): Promise<GitHubReturn> {
    const refused = (error: GitHubReturnError): GitHubReturn => ({ error });
    const code = query.get('code');
    if (!code) return refused('denied');
    const organization = this.service.requireOrganization();
    const api = this.service.api();
    let user;
    try {
      user = await api.identifyUser({
        code,
        verifier: attempt.verifier,
        redirectUri: callbackUrl(organization),
      });
    } catch (error) {
      // The person sees one short reason; the log keeps which step failed. No message holds a secret.
      console.warn(
        `[github] sign-in failed: ${error instanceof Error ? error.message : 'unknown'}`,
      );
      return refused('unavailable');
    }
    const checkedAt = this.now();
    const membership = await api.checkMembership(user.id);
    if (membership.state === 'unknown') {
      console.warn(`[github] sign-in could not confirm membership: ${membership.reason}`);
      return refused('unavailable');
    }
    if (membership.state === 'not-member') {
      // The same clear answer that ends a linked person's access in the hourly check.
      await this.service.checkUser(user.id);
      return refused('not_member');
    }
    dropExpired(this.handoffs, checkedAt);
    const handoff = randomBytes(32).toString('base64url');
    this.handoffs.set(sha256(handoff), {
      challenge: attempt.challenge,
      member: {
        userId: user.id,
        login: membership.login,
        checkedAt,
        eligible: membership.eligible,
      },
      linking: attempt.linking,
      expiresAt: this.now() + CODE_LIFETIME_MS,
    });
    return { code: handoff };
  }

  /** The first use spends the code, right or wrong. */
  redeem(proof: GitHubSignInProof, linking?: LinkingPerson): ConfirmedGitHubMember {
    const key = sha256(proof.code);
    const handoff = this.handoffs.get(key);
    this.handoffs.delete(key);
    if (
      !handoff ||
      handoff.expiresAt <= this.now() ||
      !sameText(sha256(proof.verifier), handoff.challenge) ||
      JSON.stringify(handoff.linking) !== JSON.stringify(linking)
    )
      throw new GatewayMethodError(
        'GITHUB_CODE_INVALID',
        'This GitHub sign-in has expired or was already used. Start again.',
      );
    return handoff.member;
  }
}

function callbackUrl(organization: GitHubOrganizationBinding): string {
  return new URL(GITHUB_CALLBACK_PATH, organization.publicOrigin).toString();
}
