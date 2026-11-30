import type { Command } from 'commander';

import {
  CredentialStoreRuntime,
  CredentialStoreWriter,
  isGlobalAdminBinding,
} from '@farmslot/credential-store';

import { green } from '../colors.js';
import { DEFAULT_GATEWAY_PORT } from '../gateway-profiles.js';
import { OutputContext } from '../output.js';

import { readNewPassword } from './password-prompt.js';
import { bootstrapLocalOwner, defaultOwnerPrincipalId, verifiedLocalProfile } from './up.js';

interface AuthPasswordOptions {
  principal?: string;
  clear?: boolean;
  passwordStdin?: boolean;
  port?: string;
}

/** `farmslot auth password`: owner password sign-in, and the first activation of a fresh home. */
export function registerAuthPasswordCommand(auth: Command): void {
  auth
    .command('password')
    .description(
      'Set or clear the sign-in password of a person; on a fresh home, activate sign-in for its owner',
    )
    .option('--principal <principal-id>', 'person to change; defaults to the sole admin person')
    .option('--clear', 'remove password sign-in; pairing and issued credentials keep working')
    .option('--password-stdin', 'read the password from stdin instead of a terminal prompt')
    .option(
      '--port <port>',
      'local gateway port for the first sign-in profile',
      String(DEFAULT_GATEWAY_PORT),
    )
    .action(async (opts: AuthPasswordOptions, cmd: Command) => {
      const output = new OutputContext(cmd.optsWithGlobals().json ?? false);
      try {
        const runtime = new CredentialStoreRuntime();
        const activated = runtime.isActivated();
        const principalId =
          opts.principal ?? (activated ? soleAdminPerson(runtime) : defaultOwnerPrincipalId());
        const target = runtime.findPrincipal(principalId);
        if (opts.clear) {
          if (!activated)
            throw new Error('Sign-in is not set up yet; there is no password to clear.');
          const cleared = new CredentialStoreWriter(runtime).clearPersonPassword(principalId);
          report(output, { principalId, password: cleared ? 'cleared' : 'none', activated: false });
          return;
        }
        // Setup resumes until this CLI holds a verified login, so an interrupted run converges.
        const resume =
          !activated ||
          (!verifiedLocalProfile(runtime) &&
            target?.subject.type === 'person' &&
            target.roles.some(isGlobalAdminBinding));
        if (resume) {
          const password = await readNewPassword(opts);
          const result = await bootstrapLocalOwner(port(opts.port), principalId, password);
          report(output, {
            principalId,
            password: 'set',
            activated: true,
            profile: result.profile,
            nodeCredential: result.nodeSecretPath ?? null,
          });
          return;
        }
        const writer = new CredentialStoreWriter(runtime);
        writer.setPersonPassword(principalId, await readNewPassword(opts));
        report(output, { principalId, password: 'set', activated: false });
      } catch (error) {
        output.error(error instanceof Error ? error.message : String(error));
        process.exit(1);
      }
    });
}

interface AuthPasswordReport {
  principalId: string;
  password: 'set' | 'cleared' | 'none';
  activated: boolean;
  profile?: string;
  nodeCredential?: string | null;
}

function report(output: OutputContext, result: AuthPasswordReport): void {
  if (output.json) {
    output.writeJson(result);
    return;
  }
  const change =
    result.password === 'set'
      ? `password set for '${result.principalId}'`
      : result.password === 'cleared'
        ? `password sign-in removed for '${result.principalId}'`
        : `'${result.principalId}' had no password`;
  output.write(`${green('[OK]')} ${change}\n`);
  if (result.activated)
    output.write(
      `Sign-in is now required on this gateway. This CLI is signed in through profile '${result.profile}'` +
        (result.nodeCredential ? `, and the local node uses ${result.nodeCredential}` : '') +
        '.\nOpen Command Center or Companion and sign in with this password.\n',
    );
}

function port(value: string | undefined): number {
  const parsed = Number(value ?? DEFAULT_GATEWAY_PORT);
  if (!Number.isInteger(parsed) || parsed <= 0 || parsed > 65_535)
    throw new Error('--port must be a TCP port number');
  return parsed;
}

/** Without --principal, only an unambiguous owner may be chosen. */
function soleAdminPerson(runtime: CredentialStoreRuntime): string {
  const owners = runtime
    .snapshot()
    .principals.filter(
      (principal) =>
        principal.subject.type === 'person' && principal.roles.some(isGlobalAdminBinding),
    );
  const [owner] = owners;
  if (!owner || owners.length > 1)
    throw new Error(
      owner
        ? 'Several admin people exist on this gateway. Name one with --principal <principal-id>.'
        : 'No admin person exists on this gateway. Name one with --principal <principal-id>.',
    );
  return owner.id;
}
