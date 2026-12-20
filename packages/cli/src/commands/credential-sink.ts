// `farmslot credential sink`: the secret an evidence sink takes from this host (ADR-082).
import { text } from 'node:stream/consumers';

import type { Command } from 'commander';

import { removeSinkCredential, writeSinkCredential } from '@farmslot/credential-store';

import { createEmitter } from '../envelope.js';
import { OutputContext } from '../output.js';

/** The `credential` group, with `sink` in it; the gateway's own commands join it next. */
export function credentialCommand(program: Command): Command {
  const credential = program.command('credential').description('Manage gateway credentials');
  credential
    .command('sink')
    .description('Store the secret an evidence.publish sink needs, read from standard input')
    .argument('<name>', "The project's evidence.publish.credential")
    .option('--remove', 'Remove the stored secret instead')
    .addHelpText(
      'after',
      `
An http sink takes a bearer token. An s3 sink takes ACCESS_KEY_ID:SECRET_ACCESS_KEY, with
:SESSION_TOKEN for temporary credentials. The secret is never an argument and never printed.`,
    )
    .action(async (name: string, options: { remove?: boolean }, cmd: Command) => {
      const output = new OutputContext(Boolean(cmd.optsWithGlobals().json));
      const emit = createEmitter(output, cmd);
      try {
        if (options.remove) {
          const removed = removeSinkCredential(name);
          if (output.json) output.writeJson({ name, removed });
          else output.write(removed ? `Removed ${name}.\n` : `Nothing is stored for ${name}.\n`);
          return;
        }
        if (process.stdin.isTTY)
          throw Object.assign(
            new Error(`Pipe the secret in: farmslot credential sink ${name} < <file>`),
            { code: 'SINK_CREDENTIAL_INVALID' },
          );
        const file = writeSinkCredential(name, await text(process.stdin));
        if (output.json) output.writeJson({ name, stored: true, file });
        else output.write(`Stored ${name} in ${file}, readable by you only.\n`);
      } catch (error) {
        emit.fail(error);
      }
    });
  return credential;
}
