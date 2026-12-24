// `farmslot node join` and `farmslot node leave`: a member's own machine (ADR-084).
import type { Command } from 'commander';

import { MEMBER_NODE_HOME } from '@farmslot/protocol/node/farmslot-home';

import {
  forgetMembership,
  joinAddress,
  leaveGateway,
  memberNodeHome,
  prepareMemberHome,
  readMembership,
  redeemCode,
  runNodeService,
  saveMembership,
} from '../node-membership.js';
import { OutputContext } from '../output.js';

import { promptHidden, readStreamUtf8 } from './password-prompt.js';

const HOME_HELP = `Where this node lives (default: ~/${MEMBER_NODE_HOME})`;

interface MembershipFlags {
  home?: string;
  service: boolean;
}

async function readCode(): Promise<string> {
  const code = process.stdin.isTTY
    ? await promptHidden('Code from Command Center: ')
    : await readStreamUtf8(process.stdin);
  if (!code.trim()) throw new Error('Paste the code that Command Center shows.');
  return code.trim();
}

export function registerNodeMembershipCommands(node: Command): void {
  node
    .command('join <wss-url>')
    .description(
      'Add this machine as your own. It asks for the code from Command Center, My machines.',
    )
    .option('--home <dir>', HOME_HELP)
    .option('--no-service', 'Save the configuration without installing the service')
    .action(async (address: string, flags: MembershipFlags, cmd: Command) => {
      const output = new OutputContext(cmd.optsWithGlobals().json ?? false);
      try {
        const url = joinAddress(address);
        const home = memberNodeHome(flags.home);
        const os = prepareMemberHome(home, flags.service);
        process.stderr.write(
          'Every administrator of this gateway will be able to run commands here as your account,\n' +
            'and agents that work here can read its SSH keys, browser profiles, cloud tokens and AI logins.\n' +
            'Use a separate OS account if that is too much.\n',
        );
        const grant = await redeemCode(url, await readCode(), os);
        saveMembership(home, url, grant);
        if (flags.service) runNodeService(home, 'install');
        const { machine } = grant;
        // Without the service nothing has connected yet, and only a connected machine can be approved.
        const state = flags.service ? 'pending' : 'joining';
        if (output.json) output.writeJson({ machine, home, state });
        else
          output.write(
            `This machine is ${machine}. An administrator has 24 hours from now to approve it${flags.service ? '' : ', and can do so only after its node connects'}. Until then it does nothing.\n`,
          );
      } catch (error) {
        output.error(error instanceof Error ? error.message : String(error));
        process.exit(1);
      }
    });

  node
    .command('leave')
    .description('Remove this machine from its gateway and delete its credential')
    .option('--home <dir>', HOME_HELP)
    .option('--no-service', 'Leave a service you manage yourself alone')
    .action(async (flags: MembershipFlags, cmd: Command) => {
      const output = new OutputContext(cmd.optsWithGlobals().json ?? false);
      try {
        const home = memberNodeHome(flags.home);
        const membership = readMembership(home);
        if (!membership) throw new Error(`No machine joined from ${home}.`);
        const alreadyGone = await leaveGateway(home, membership);
        if (flags.service) runNodeService(home, 'remove');
        forgetMembership(home, membership);
        const { machine } = membership;
        if (output.json) output.writeJson({ machine, left: true, alreadyGone });
        else
          output.write(
            alreadyGone
              ? `The gateway had already removed ${machine}. Its files are gone from here too.\n`
              : `${machine} left the gateway. Code that agents checked out here stays on this machine.\n`,
          );
      } catch (error) {
        output.error(error instanceof Error ? error.message : String(error));
        process.exit(1);
      }
    });
}
