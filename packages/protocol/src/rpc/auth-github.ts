// GitHub sign-in and account linking (ADR-084). The gateway talks to GitHub; a client only holds a
// verifier, and trades it with a one-use code for its own Farmslot session. No GitHub token and no
// Farmslot token ever travels in a URL.
import { isRecord } from '../recipe/common.js';

/** Where GitHub returns to, below the gateway's public origin. */
export const GITHUB_CALLBACK_PATH = '/auth/github/callback';

/** Where GitHub delivers the App's webhooks, below the same origin. */
export const GITHUB_APP_WEBHOOK_PATH = '/webhook/github-app';

/** The page `farmslot login --github` serves on 127.0.0.1 for the browser to return to. */
export const GITHUB_CLI_RETURN_PATH = '/farmslot/github';

export interface GitHubSignInStartParams {
  /** base64url SHA-256 of the verifier this client keeps to itself. */
  challenge: string;
  /** The page the browser returns to: one the gateway lists, or the CLI's own loopback page. */
  returnTarget: string;
}

export interface GitHubSignInStartResult {
  /** The GitHub page to open. */
  authorizeUrl: string;
  expiresAt: string;
}

/** Linking also needs a fresh Farmslot sign-in proof, not only an open session. */
export type GitHubLinkStartParams = GitHubSignInStartParams &
  ({ password: string; credential?: never } | { credential: string; password?: never });

export type GitHubLinkStartResult = GitHubSignInStartResult;

/** A one-use code and the verifier it was issued for. */
export interface GitHubSignInProof {
  code: string;
  verifier: string;
}

export type GitHubLinkCompleteParams = GitHubSignInProof;

export interface GitHubLinkCompleteResult {
  github: { login: string };
}

const RETURN_ERRORS = {
  denied: 'GitHub sign-in was cancelled.',
  not_member:
    'This GitHub account is not an active member of the gateway’s organization. Accept the invitation or ask an organization owner.',
  unavailable: 'GitHub could not confirm this account right now. Try again.',
} as const;

/** Why a browser came back without a code. */
export type GitHubReturnError = keyof typeof RETURN_ERRORS;

/** What the browser brings back: a code to redeem, or why there is none. */
export type GitHubReturn = { code: string } | { error: GitHubReturnError };

export function gitHubReturnErrorMessage(error: GitHubReturnError): string {
  return RETURN_ERRORS[error];
}

const RETURN_CODE = 'farmslot_github_code';
const RETURN_ERROR = 'farmslot_github_error';

/**
 * A page receives the reply in the fragment, which browsers send to no server. The CLI's loopback
 * page has to read it on its own server, so it alone receives a query.
 */
export function gitHubReturnUrl(target: string, reply: GitHubReturn, loopback: boolean): string {
  const url = new URL(target);
  const params = new URLSearchParams(
    'code' in reply ? { [RETURN_CODE]: reply.code } : { [RETURN_ERROR]: reply.error },
  );
  if (loopback) url.search = params.toString();
  else url.hash = params.toString();
  return url.toString();
}

/** Reads a fragment or query written by `gitHubReturnUrl`; null for any other one. */
export function parseGitHubReturn(value: string): GitHubReturn | null {
  if (!value.includes(RETURN_CODE) && !value.includes(RETURN_ERROR)) return null;
  const params = new URLSearchParams(value.replace(/^[#?]/u, ''));
  const code = params.get(RETURN_CODE);
  if (code) return { code };
  const error = params.get(RETURN_ERROR);
  if (error === null) return null;
  return { error: error === 'denied' || error === 'not_member' ? error : 'unavailable' };
}

export function isGitHubSignInStartResult(value: unknown): value is GitHubSignInStartResult {
  return (
    isRecord(value) && typeof value.authorizeUrl === 'string' && typeof value.expiresAt === 'string'
  );
}

export function isGitHubLinkCompleteResult(value: unknown): value is GitHubLinkCompleteResult {
  return isRecord(value) && isRecord(value.github) && typeof value.github.login === 'string';
}
