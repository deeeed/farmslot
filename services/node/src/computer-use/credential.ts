// credential.ts: the secret of one lease, left where only recipes of the leased checkout look.
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { COMPUTER_USE_CREDENTIAL_FILE } from '@farmslot/protocol';

import { run } from './host.js';

export interface LeaseCredential {
  matches(offered: string): boolean;
  remove(): Promise<void>;
}

/** Write a new secret to the checkout's own git directory, which Git never tracks or shows. */
export async function issueCredential(slotRepo: string): Promise<LeaseCredential> {
  const gitDir = (
    await run('/usr/bin/git', ['-C', slotRepo, 'rev-parse', '--absolute-git-dir'])
  ).trim();
  const file = path.join(gitDir, COMPUTER_USE_CREDENTIAL_FILE);
  const secret = Buffer.from(randomBytes(32).toString('hex'));
  // A crashed service may have left an old one, with its own mode.
  await rm(file, { force: true });
  await writeFile(file, secret, { flag: 'wx', mode: 0o600 });
  return {
    matches: (offered) => {
      const given = Buffer.from(offered);
      return given.length === secret.length && timingSafeEqual(given, secret);
    },
    remove: () => rm(file, { force: true }),
  };
}
