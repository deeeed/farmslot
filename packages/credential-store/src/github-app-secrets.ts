// What Farmslot presents to GitHub as its own App (ADR-084): private files beside the store, as for
// evidence sinks. They never enter `credentials.json`, a log line or project configuration.
// The files are named after the App, so preparing another one leaves the App in use working.
import { createPrivateKey } from 'node:crypto';
import { existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';

import { currentFarmPaths } from '@farmslot/protocol/node/farm-paths';

import { readPrivateFile, writePrivateFile } from './private-secret-file.js';

export interface GitHubAppSecrets {
  privateKey: string;
  clientSecret: string;
  webhookSecret: string;
}

/** `*.secret` is the name the blind-trial sandbox and the file denylist already keep private. */
const FILES: Record<keyof GitHubAppSecrets, string> = {
  privateKey: 'private-key.secret',
  clientSecret: 'client.secret',
  webhookSecret: 'webhook.secret',
};

function refuse(message: string): never {
  throw Object.assign(new Error(message), { code: 'GITHUB_APP_SECRET_INVALID' });
}

export function gitHubAppSecretPath(
  appId: number,
  name: keyof GitHubAppSecrets,
  env: NodeJS.ProcessEnv = process.env,
): string {
  return join(currentFarmPaths('node', env).config, `github-app-${appId}-${FILES[name]}`);
}

export function readGitHubAppSecret(
  appId: number,
  name: keyof GitHubAppSecrets,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const file = gitHubAppSecretPath(appId, name, env);
  const value = existsSync(file) ? readPrivateFile(file, refuse) : '';
  if (!value) refuse(`${file} is missing. Run \`farmslot org init\` again to store the App keys.`);
  return value;
}

/** Checks every value before writing any, so a bad key never replaces part of a working set. */
export function writeGitHubAppSecrets(
  appId: number,
  secrets: GitHubAppSecrets,
  env: NodeJS.ProcessEnv = process.env,
): void {
  const privateKey = secrets.privateKey.trim();
  try {
    if (createPrivateKey(privateKey).asymmetricKeyType !== 'rsa') refuse('');
  } catch {
    // OpenSSL's message may describe the key, so say only which value is wrong.
    refuse('The GitHub App private key is not an RSA key in PEM form.');
  }
  const clientSecret = secrets.clientSecret.trim();
  const webhookSecret = secrets.webhookSecret.trim();
  if (!clientSecret || /\s/u.test(clientSecret)) refuse('The GitHub App client secret is invalid.');
  if (webhookSecret.length < 16)
    refuse('The GitHub App webhook secret must have at least 16 characters.');
  writePrivateFile(gitHubAppSecretPath(appId, 'privateKey', env), privateKey);
  writePrivateFile(gitHubAppSecretPath(appId, 'clientSecret', env), clientSecret);
  writePrivateFile(gitHubAppSecretPath(appId, 'webhookSecret', env), webhookSecret);
}

/** For an App this gateway no longer uses. */
export function removeGitHubAppSecrets(appId: number, env: NodeJS.ProcessEnv = process.env): void {
  for (const name of ['privateKey', 'clientSecret', 'webhookSecret'] as const)
    rmSync(gitHubAppSecretPath(appId, name, env), { force: true });
}
