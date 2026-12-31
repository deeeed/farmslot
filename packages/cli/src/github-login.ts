// `farmslot login --github`: the browser signs in at GitHub, this process redeems the result.
import { createHash, randomBytes } from 'node:crypto';

import {
  GITHUB_CLI_RETURN_PATH,
  gitHubReturnErrorMessage,
  isGitHubSignInStartResult,
  Methods,
  parseGitHubReturn,
} from '@farmslot/protocol';

import { exchangePerson, type StagedPersonExchange } from './gateway-auth.js';
import { GatewayClient } from './gateway-client.js';
import { openLoopbackPage } from './loopback-page.js';

const WAIT_MS = 10 * 60_000;

export async function signInWithGitHub(
  gatewayUrl: string,
  open: (url: string) => void,
): Promise<StagedPersonExchange> {
  const verifier = randomBytes(32).toString('base64url');
  const page = await openLoopbackPage({
    path: GITHUB_CLI_RETURN_PATH,
    timeoutMs: WAIT_MS,
    accept: (query) => parseGitHubReturn(query.toString()) !== null,
    done: 'Farmslot has the answer. You can close this tab.',
  });
  try {
    const started = await new GatewayClient({
      url: gatewayUrl,
      timeout: 10_000,
      credential: null,
    }).call(Methods.AUTH_GITHUB_START, {
      challenge: createHash('sha256').update(verifier).digest('base64url'),
      returnTarget: `${page.origin}${GITHUB_CLI_RETURN_PATH}`,
    });
    if (!isGitHubSignInStartResult(started))
      throw new Error('The gateway did not start a GitHub sign-in.');
    open(started.authorizeUrl);
    const reply = parseGitHubReturn((await page.result).toString());
    if (!reply || 'error' in reply)
      throw new Error(gitHubReturnErrorMessage(reply ? reply.error : 'unavailable'));
    return await exchangePerson(
      { url: gatewayUrl },
      { github: { code: reply.code, verifier } },
      { bind: true },
    );
  } finally {
    page.close();
  }
}
