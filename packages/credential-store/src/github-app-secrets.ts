// What Farmslot presents to GitHub as its own App (ADR-084): private files beside the store, as for
// evidence sinks. They never enter `credentials.json`, a log line or project configuration.
// A key set is written once and never reused: the store names the one in use, so saving the store
// switches all three keys at once, and nothing else can touch them.
import { createPrivateKey, randomBytes } from 'node:crypto';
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

/** Where a new App's keys wait for its binding: GitHub shows them only once. */
export function preparedGitHubAppKeySet(appId: number): string {
  return String(appId);
}

export function newGitHubAppKeySet(appId: number): string {
  return `${appId}-${randomBytes(8).toString('hex')}`;
}

/** Part of a file name, so nothing but these two shapes. */
export function isGitHubAppKeySet(value: unknown): value is string {
  return typeof value === 'string' && /^\d+(-[0-9a-f]{16})?$/u.test(value);
}

function refuse(message: string): never {
  throw Object.assign(new Error(message), { code: 'GITHUB_APP_SECRET_INVALID' });
}

export function gitHubAppSecretPath(
  keySet: string,
  name: keyof GitHubAppSecrets,
  env: NodeJS.ProcessEnv = process.env,
): string {
  return join(currentFarmPaths('node', env).config, `github-app-${keySet}-${FILES[name]}`);
}

export function readGitHubAppSecret(
  keySet: string,
  name: keyof GitHubAppSecrets,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const file = gitHubAppSecretPath(keySet, name, env);
  const value = existsSync(file) ? readPrivateFile(file, refuse) : '';
  if (!value) refuse(`${file} is missing. Run \`farmslot org init\` again to store the App keys.`);
  return value;
}

/** Checks every value before writing any, so a bad key never replaces part of a working set. */
export function writeGitHubAppSecrets(
  keySet: string,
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
  writePrivateFile(gitHubAppSecretPath(keySet, 'privateKey', env), privateKey);
  writePrivateFile(gitHubAppSecretPath(keySet, 'clientSecret', env), clientSecret);
  writePrivateFile(gitHubAppSecretPath(keySet, 'webhookSecret', env), webhookSecret);
}

/** For a key set the store no longer names. */
export function removeGitHubAppSecrets(keySet: string, env: NodeJS.ProcessEnv = process.env): void {
  for (const name of ['privateKey', 'clientSecret', 'webhookSecret'] as const)
    rmSync(gitHubAppSecretPath(keySet, name, env), { force: true });
}
