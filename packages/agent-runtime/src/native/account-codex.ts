import {
  accountObject,
  accountProtocolProbe,
  accountString,
  observeNativeAccount,
  signedOutAccount,
  unavailableAccount,
} from './account-common.js';
import { codexRateLimitWindows } from './account-quota.js';
import type { NativeAccountProbeOptions, NativeAccountState } from './account-types.js';
import { JsonLineProcess } from './process.js';

const RATE_LIMIT_READ_TIMEOUT_MS = 8_000;
type RateLimitSnapshot = { primary?: unknown; secondary?: unknown } | null;

/** Live quota over the probe's app-server; absent when the account cannot report one. */
async function codexSeatQuota(
  read: () => Promise<unknown>,
  updated: () => unknown,
): Promise<Pick<NativeAccountState, 'quota'>> {
  let timer: NodeJS.Timeout | undefined;
  const response = await Promise.race([
    read(),
    new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error('timeout')), RATE_LIMIT_READ_TIMEOUT_MS);
    }),
  ]).catch(() => {
    // Quota is advisory: the login still stands. Provider error text may carry account data.
    console.warn('[native-account] codex rate-limit read unavailable');
    return undefined;
  });
  clearTimeout(timer);
  // A sparse `account/rateLimits/updated` during the probe is newer than the read.
  const readSnapshot = (response as { rateLimits?: RateLimitSnapshot } | undefined)?.rateLimits;
  const live = updated() as RateLimitSnapshot | undefined;
  const windows = codexRateLimitWindows({
    primary: live?.primary ?? readSnapshot?.primary,
    secondary: live?.secondary ?? readSnapshot?.secondary,
  });
  return windows.length
    ? { quota: { windows, source: 'native-rpc', observedAt: new Date().toISOString() } }
    : {};
}

export function codexAccountState(value: unknown): NativeAccountState {
  const result = accountObject(value);
  if (result.account === null)
    return result.requiresOpenaiAuth === true
      ? signedOutAccount()
      : { ...unavailableAccount(), reason: 'native-auth-unavailable' };
  const account = accountObject(result.account);
  if (account.type === 'apiKey')
    return { login: 'authenticated', mode: 'api', identityQuality: 'unavailable' };
  if (account.type === 'amazonBedrock')
    return { login: 'authenticated', mode: 'other', identityQuality: 'unavailable' };
  if (account.type !== 'chatgpt') return { ...unavailableAccount(), reason: 'malformed-status' };
  const email = accountString(account.email);
  return {
    login: 'authenticated',
    mode: 'subscription',
    ...(email ? { identity: { email } } : {}),
    identityQuality: email ? 'display-only' : 'unavailable',
  };
}
export function observeCodexAccount(options: NativeAccountProbeOptions) {
  return observeNativeAccount('codex', 'codex', options, async (context) => {
    let exited = false;
    let cleanupConfirmed = false;
    let updatedRateLimits: unknown;
    const child = new JsonLineProcess(
      context.executable,
      ['app-server'],
      context,
      (message) => {
        if (message.method === 'account/rateLimits/updated')
          updatedRateLimits = (message.params as { rateLimits?: unknown } | undefined)?.rateLimits;
        if (message.id !== undefined && message.method)
          child.write({
            id: message.id,
            error: {
              code: -32601,
              message: 'Account observation does not implement client operations',
            },
          });
      },
      (_error, stopped) => {
        exited = true;
        cleanupConfirmed = stopped;
      },
    );
    return accountProtocolProbe(
      child,
      async () => {
        await child.request('initialize', {
          clientInfo: { name: 'farmslot-account-status', version: '1' },
          capabilities: { experimentalApi: true },
        });
        child.write({ method: 'initialized', params: {} });
        const state = codexAccountState(
          await child.request('account/read', { refreshToken: false }),
        );
        // API-key logins have no plan windows; signed-out seats have no account to read.
        if (!options.quota || state.login === 'signed-out' || state.mode === 'api') return state;
        const quota = await codexSeatQuota(
          () => child.request('account/rateLimits/read', { excludeResetCreditDetails: true }),
          () => updatedRateLimits,
        );
        return { ...state, ...quota };
      },
      () => exited && cleanupConfirmed,
    );
  });
}
