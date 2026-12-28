import { execFileSync, spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import signMac from '../build/sign-mac.cjs';

import { bundledHelperPath, verifyBundle } from './verify-bundle.mjs';

export function requireNotarizationCredentials(env) {
  const groups = [
    ['APPLE_ID', 'APPLE_APP_SPECIFIC_PASSWORD', 'APPLE_TEAM_ID'],
    ['APPLE_API_KEY', 'APPLE_API_KEY_ID', 'APPLE_API_ISSUER'],
    ['APPLE_KEYCHAIN_PROFILE'],
  ];
  for (const names of groups) {
    // Match electron-builder's precedence so a partial higher-priority method fails closed.
    const triggers = names[0] === 'APPLE_ID' ? names.slice(0, 2) : names;
    if (!triggers.some((name) => env[name])) continue;
    const missing = names.filter((name) => !env[name]?.trim());
    if (missing.length)
      throw new Error(`Missing notarization environment variables: ${missing.join(', ')}`);
    return;
  }
  throw new Error(
    'Notarization credentials are required. See README.md before creating a distribution build.',
  );
}

/** Read `codesign --display` output, which macOS prints to stderr. */
function describeSignature(file) {
  const result = spawnSync('codesign', ['--display', '--verbose=2', file], { encoding: 'utf8' });
  if (result.status !== 0) throw new Error(`${file} is not signed: ${result.stderr}`);
  return result.stderr;
}

/** The helper must share the app's team, keep its own identifier and use the hardened runtime. */
export function requireHelperSignature(helperSignature, appSignature) {
  const field = (text, name) => new RegExp(`^${name}=(.+)$`, 'm').exec(text)?.[1];
  const identifier = field(helperSignature, 'Identifier');
  if (identifier !== signMac.HELPER_IDENTIFIER)
    throw new Error(`capture-helper is signed as ${identifier}, not ${signMac.HELPER_IDENTIFIER}.`);
  const team = field(helperSignature, 'TeamIdentifier');
  if (!team || team === 'not set' || team !== field(appSignature, 'TeamIdentifier'))
    throw new Error(`capture-helper is signed by team ${team}, not by the team of the app.`);
  if (!/^CodeDirectory .*flags=\S*\(\S*\bruntime\b/m.test(helperSignature))
    throw new Error('capture-helper is signed without the hardened runtime.');
  if (!field(helperSignature, 'Timestamp'))
    throw new Error('capture-helper is signed without a secure timestamp.');
}

export function verifyDistribution(app, run = execFileSync, describe = describeSignature) {
  run('codesign', ['--verify', '--deep', '--strict', app], { stdio: 'inherit' });
  // --deep covers the helper's signature, but accepts any signer, identifier and options for it.
  requireHelperSignature(describe(bundledHelperPath(app)), describe(app));
  // The ticket stapled to the app covers the helper: a bare executable cannot be stapled.
  run('xcrun', ['stapler', 'validate', app], { stdio: 'inherit' });
  run('spctl', ['--assess', '--type', 'execute', '--verbose', app], { stdio: 'inherit' });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv[2] === 'preflight') {
    requireNotarizationCredentials(process.env);
  } else if (process.argv[2] === 'verify') {
    const app = resolve('release/mac-arm64/Farmslot.app');
    verifyBundle(app);
    verifyDistribution(app);
  } else {
    throw new Error('Expected preflight or verify.');
  }
}
