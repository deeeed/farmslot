// The browser half of GitHub sign-in and account linking (ADR-084). Loaded only when a gateway
// offers it or the browser has just come back from GitHub.
import {
  type GitHubLinkStartParams,
  gitHubReturnErrorMessage,
  type GitHubSignInStartParams,
  isGitHubLinkCompleteResult,
  isGitHubSignInStartResult,
  isRecord,
  Methods,
  parseGitHubReturn,
} from '@farmslot/protocol';

import { gateway } from '../gateway-client.js';

import { navigateHash } from './url-state.js';

/** Survives the trip to GitHub in this tab only; the verifier never leaves this page otherwise. */
const ATTEMPT_KEY = 'farmslot:github-attempt';
const CHANGED = 'farmslot:github-account-changed';
const LINK_ROUTE = '#config/interface';
const START_TIMEOUT_MS = 15_000;

interface Attempt {
  purpose: 'sign-in' | 'link';
  verifier: string;
  gatewayUrl: string;
  route: string;
}

export interface GitHubNotice {
  text: string;
  failed: boolean;
}

let notice: GitHubNotice | null = null;

export function gitHubNotice(): GitHubNotice | null {
  return notice;
}

export function subscribeGitHubNotice(listener: () => void): () => void {
  window.addEventListener(CHANGED, listener);
  return () => window.removeEventListener(CHANGED, listener);
}

function show(next: GitHubNotice | null): void {
  notice = next;
  window.dispatchEvent(new CustomEvent(CHANGED));
}

function fail(error: unknown): void {
  show({ text: error instanceof Error ? error.message : String(error), failed: true });
}

function base64Url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replaceAll('=', '');
}

/** Sends the browser to GitHub once the gateway accepted the attempt. */
async function leaveForGitHub(
  purpose: Attempt['purpose'],
  start: (params: GitHubSignInStartParams) => Promise<unknown>,
): Promise<void> {
  if (!globalThis.crypto?.subtle)
    throw new Error('Open Command Center over HTTPS or localhost to sign in with GitHub.');
  const verifier = base64Url(crypto.getRandomValues(new Uint8Array(32)));
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  const attempt: Attempt = {
    purpose,
    verifier,
    gatewayUrl: gateway.gatewayUrl,
    route: purpose === 'link' ? LINK_ROUTE : location.hash,
  };
  const started = await start({
    challenge: base64Url(new Uint8Array(digest)),
    returnTarget: `${location.origin}${location.pathname}`,
  });
  if (!isGitHubSignInStartResult(started))
    throw new Error('The gateway did not start a GitHub sign-in.');
  sessionStorage.setItem(ATTEMPT_KEY, JSON.stringify(attempt));
  location.assign(started.authorizeUrl);
}

/** One request on its own socket: a signed-out client keeps its main one closed. */
function requestSignedOut(method: string, params: unknown): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(gateway.gatewayUrl);
    const settle = (finish: () => void) => {
      clearTimeout(timer);
      socket.close();
      finish();
    };
    const timer = setTimeout(
      () => settle(() => reject(new Error('The gateway did not answer in time.'))),
      START_TIMEOUT_MS,
    );
    socket.addEventListener('open', () =>
      socket.send(JSON.stringify({ type: 'req', id: 'github', method, params })),
    );
    socket.addEventListener('close', () =>
      settle(() => reject(new Error('The gateway closed the connection.'))),
    );
    socket.addEventListener('message', (event) => {
      const frame: unknown = JSON.parse(String(event.data));
      if (!isRecord(frame) || frame.id !== 'github') return;
      const message = isRecord(frame.error) ? frame.error.message : undefined;
      settle(() =>
        frame.ok === true
          ? resolve(frame.payload)
          : reject(new Error(typeof message === 'string' ? message : 'GitHub sign-in failed.')),
      );
    });
  });
}

export async function startGitHubSignIn(): Promise<void> {
  show(null);
  try {
    await leaveForGitHub('sign-in', (params) =>
      requestSignedOut(Methods.AUTH_GITHUB_START, params),
    );
  } catch (error) {
    fail(error);
  }
}

export async function startGitHubLink(
  proof: { password: string } | { credential: string },
): Promise<void> {
  show(null);
  try {
    await leaveForGitHub('link', (start) => {
      const params: GitHubLinkStartParams = { ...start, ...proof };
      return gateway.request(Methods.AUTH_GITHUB_LINK_START, params);
    });
  } catch (error) {
    fail(error);
  }
}

function takeAttempt(): Attempt | null {
  const raw = sessionStorage.getItem(ATTEMPT_KEY);
  sessionStorage.removeItem(ATTEMPT_KEY);
  const value: unknown = raw ? JSON.parse(raw) : null;
  if (
    !isRecord(value) ||
    (value.purpose !== 'sign-in' && value.purpose !== 'link') ||
    typeof value.verifier !== 'string' ||
    typeof value.gatewayUrl !== 'string' ||
    typeof value.route !== 'string'
  )
    return null;
  const { purpose, verifier, gatewayUrl, route } = value;
  return { purpose, verifier, gatewayUrl, route };
}

/** Resolves once this client is signed in, and rejects when it needs a sign-in instead. */
function signedIn(): Promise<void> {
  return new Promise((resolve, reject) => {
    let stop = () => {};
    const settle = () => {
      const state = gateway.connectionState;
      if (state !== 'connected' && state !== 'auth_required') return false;
      stop();
      if (state === 'connected') resolve();
      else reject(new Error('Sign in again, then link your GitHub account.'));
      return true;
    };
    if (!settle()) stop = gateway.onConnectionChange(() => void settle());
  });
}

/** `fragment` is what GitHub sign-in added to this page's address; it is already gone from there. */
export async function finishGitHubReturn(fragment: string): Promise<void> {
  try {
    const attempt = takeAttempt();
    navigateHash(attempt?.route || '#home', 'replace');
    const reply = parseGitHubReturn(fragment);
    if (!reply) return;
    if ('error' in reply) throw new Error(gitHubReturnErrorMessage(reply.error));
    if (!attempt || attempt.gatewayUrl !== gateway.gatewayUrl)
      throw new Error('This GitHub sign-in was started somewhere else. Start again here.');
    const proof = { code: reply.code, verifier: attempt.verifier };
    if (attempt.purpose === 'sign-in') {
      await gateway.signIn({ github: proof });
      gateway.connect();
      return;
    }
    await signedIn();
    const linked = await gateway.request(Methods.AUTH_GITHUB_LINK_COMPLETE, proof);
    if (!isGitHubLinkCompleteResult(linked))
      throw new Error('The gateway did not confirm the link.');
    show({ text: `Linked @${linked.github.login}.`, failed: false });
    // The signed-in summary, and with it "Mine", names the account from the next connection on.
    gateway.reconnect();
  } catch (error) {
    fail(error);
  }
}
