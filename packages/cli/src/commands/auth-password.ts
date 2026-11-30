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
import { bootstrapLocalOwner, defaultOwnerPrincipalId, readSetupMarker } from './up.js';

interface AuthPasswordOptions {
  principal?: string;
  clear?: boolean;
  passwordStdin?: boolean;
  port?: string;
  node?: boolean;
}

/** `farmslot auth password` always edits the local credential store and must reject remote target flags. */
export function assertLocalAuthPasswordTarget(globals: { gateway?: string; url?: string }): void {
  if (globals.gateway || globals.url) {
    throw new Error(
      '`farmslot auth password` only updates the local credential store (FARMSLOT_HOME) and does not accept --gateway or --url. Run it on the gateway host without remote target flags.',
    );
  }
}

/** `farmslot auth password`: owner password sign-in, and the first activation of a fresh home. */
export function registerAuthPasswordCommand(auth: Command): void {
  auth
    .command('password')
    .description(
      'Set or clear a person sign-in password in the local credential store (local-only; on a fresh home, activates sign-in for its owner)',
    )
    .option('--principal <principal-id>', 'person to change; defaults to the sole admin person')
    .option('--clear', 'remove password sign-in; pairing and issued credentials keep working')
    .option('--password-stdin', 'read the password from stdin instead of a terminal prompt')
    .option(
      '--port <port>',
      'local gateway port for the first sign-in profile',
      String(DEFAULT_GATEWAY_PORT),
    )
    .option('--no-node', 'skip provisioning a local node credential during first setup')
    .action(async (opts: AuthPasswordOptions, cmd: Command) => {
      const globals = cmd.optsWithGlobals() as { json?: boolean; gateway?: string; url?: string };
      const output = new OutputContext(globals.json ?? false);
      try {
        assertLocalAuthPasswordTarget(globals);
        const runtime = new CredentialStoreRuntime();
        const activated = runtime.isActivated();
        // Only the durable setup record, never a missing profile, marks setup as unfinished.
        const pending = readSetupMarker();
        const principalId =
          opts.principal ??
          pending?.principalId ??
          (activated ? soleAdminPerson(runtime) : defaultOwnerPrincipalId());
        if (opts.clear) {
          if (!activated)
            throw new Error('Sign-in is not set up yet; there is no password to clear.');
          const targetPerson = runtime
            .snapshot()
            .principals.find((p) => p.id === principalId && p.subject.type === 'person');
          const expectedGeneration =
            !opts.principal && pending
              ? (pending.ownerGeneration ?? 0)
              : targetPerson
                ? (targetPerson.generation ?? 0)
                : undefined;
          const cleared = new CredentialStoreWriter(runtime).clearPersonPassword(
            principalId,
            expectedGeneration,
          );
          report(output, { principalId, password: cleared ? 'cleared' : 'none', activated: false });
          return;
        }
        if (!activated || pending) {
          const password = await readNewPassword({ ...opts, json: Boolean(globals.json) });
          const nodeFlagExplicit = cmd.getOptionValueSource('node') === 'cli';
          const result = await bootstrapLocalOwner(port(opts.port), principalId, password, {
            ...(nodeFlagExplicit ? { skipLocalNode: opts.node === false } : {}),
          });
          report(output, {
            principalId,
            password: 'set',
            activated: true,
            profile: result.profile,
            nodeCredential: result.nodeSecretPath ?? null,
          });
          return;
        }
        const targetPrincipal = runtime
          .snapshot()
          .principals.find((p) => p.id === principalId && p.subject.type === 'person');
        if (!targetPrincipal) {
          throw new Error(`Principal '${principalId}' does not exist or is not a person.`);
        }
        const expectedGeneration = targetPrincipal.generation ?? 0;
        const writer = new CredentialStoreWriter(runtime);
        writer.setPersonPassword(
          principalId,
          await readNewPassword({ ...opts, json: Boolean(globals.json) }),
          expectedGeneration,
        );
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
