// commands/pair.ts — mint pairing codes and render a QR to pair the mobile app.
//
// The companion app (App Store / Play Store) scans this QR, exchanges its one
// device code for a credential, and connects to the gateway for tmux control. The
// QR carries one profile per reachable address (LAN, and Tailscale when present);
// the app tries each and keeps whichever connects (gateway-pairing.ts fallback).
//
// Requires the gateway to run with token/password auth — pairing.create rejects
// an unauthenticated gateway. `farmslot up` starts it that way.

import type { Command } from 'commander';
import * as QRCode from 'qrcode';

import {
  buildGatewayPairingQrPayload,
  type PairingAuthority,
  type PairingCandidatesResult,
  type PairingCreateResult,
} from '@farmslot/protocol';

import { bold, cyan, dim, green } from '../colors.js';
import { resolveContext } from '../context.js';
import { createEmitter } from '../envelope.js';
import { DEFAULT_GATEWAY_PORT } from '../gateway-profiles.js';
import { withProgress } from '../progress.js';

export interface PairOptions {
  principal?: string;
  newService?: string;
  role?: Array<'admin' | 'operator'>;
}

export function registerPairCommand(program: Command): void {
  program
    .command('pair')
    .description('Show a QR to pair the mobile companion app for tmux control')
    .option('--principal <principal-id>', 'pair as an existing principal')
    .option('--new-service <display-name>', 'create a service principal when the code is redeemed')
    .option('--role <role...>', 'required role bindings for --new-service')
    .action(async (opts: PairOptions, cmd: Command) => {
      const { client, output, target } = resolveContext(cmd);
      const emit = createEmitter(output, cmd);
      let authority: PairingAuthority;
      try {
        authority = pairingAuthority(opts);
      } catch (error) {
        emit.fail(error);
        return;
      }
      const port = new URL(target.url).port || String(DEFAULT_GATEWAY_PORT);
      const { candidates: addresses } = await withProgress(
        'Finding pairing addresses',
        () => client.call<PairingCandidatesResult>('pairing.candidates', { port: Number(port) }),
        !emit.machine,
      );
      if (addresses.length === 0) {
        emit.fail(
          Object.assign(new Error('No reachable LAN or Tailscale address found.'), {
            code: 'NO_PAIRING_ADDRESS',
            userAction:
              'Connect to a network, or install and sign in to Tailscale for away-from-LAN pairing, then re-run `farmslot pair`.',
          }),
        );
        return;
      }

      const primaryAddress = addresses[0]!;
      const pairing = await withProgress(
        'Creating pairing code',
        () =>
          client.call<PairingCreateResult>('pairing.create', {
            gatewayUrl: primaryAddress.gatewayUrl,
            profileName: primaryAddress.profileName,
            authority,
          }),
        !emit.machine,
      );
      const payload = buildGatewayPairingQrPayload(pairing, addresses);
      const profiles = payload.profiles;

      const qr = await QRCode.toString(JSON.stringify(payload), { type: 'terminal', small: true });
      if (emit.machine) {
        // Machine envelope (matrix: legacy raw-JSON output resolved); the QR
        // payload lives under data.payload.
        emit.ok({ payload });
        process.stderr.write(`\n${qr}\n`);
        return;
      }

      output.write(`\n${qr}\n`);
      output.write(`${bold('Scan with the Farmslot companion app')} (App Store / Play Store)\n\n`);
      for (const profile of profiles) {
        output.write(`  ${green('•')} ${profile.profileName}  ${cyan(profile.url)}\n`);
      }
      const commandCenterUrl = profiles
        .map((profile) => commandCenterUrlFromGatewayUrl(profile.url))
        .find((url): url is string => url !== null);
      if (commandCenterUrl) {
        output.write(`\n  ${bold('Command Center')}  ${cyan(commandCenterUrl)}\n`);
      }
      const hasTailscale = profiles.some(
        (profile) => profile.profileName?.includes('(Tailscale') ?? false,
      );
      if (hasTailscale) {
        output.write(
          `${dim('  Tailscale detected — scan on any device signed into this tailnet.')}\n`,
        );
      } else {
        output.write(
          `${dim('  Tip: install and sign in to Tailscale on this Mac and phone, then re-run farmslot pair for away-from-LAN access.')}\n`,
        );
      }
      output.write(`${dim(`  codes expire ${profiles[0]?.expiresAt ?? 'unknown'}`)}\n`);
    });
}

export function commandCenterUrlFromGatewayUrl(gatewayUrl: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(gatewayUrl);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'wss:' || !parsed.hostname) return null;
  const portSuffix = parsed.port && parsed.port !== '443' ? `:${parsed.port}` : '';
  const trimmedPath = parsed.pathname.replace(/\/+$/u, '');
  const basePath = trimmedPath.endsWith('/ws') ? trimmedPath.slice(0, -'/ws'.length) : trimmedPath;
  const baseUrl = `https://${parsed.hostname}${portSuffix}${basePath}/`;
  const wsPath = trimmedPath || '/ws';
  if (wsPath === '/ws') return baseUrl;
  const canonicalWsUrl = `wss://${parsed.hostname}${portSuffix}${wsPath}`;
  const connect = Buffer.from(
    JSON.stringify({ v: 1, gatewayUrl: canonicalWsUrl }),
    'utf8',
  ).toString('base64url');
  return `${baseUrl}#connect=${connect}`;
}

export function pairingAuthority(opts: PairOptions): PairingAuthority {
  if (Boolean(opts.principal) === Boolean(opts.newService)) {
    throw Object.assign(new Error('use exactly one of --principal or --new-service'), {
      code: 'INVALID_PARAMS',
      userAction: 're-run with --principal <id>, or --new-service <name> --role <role>',
    });
  }
  if (opts.principal) return { kind: 'existing-principal', principalId: opts.principal };
  const roles = opts.role;
  if (!opts.newService || !roles?.length) {
    throw Object.assign(new Error('--new-service requires at least one --role'), {
      code: 'INVALID_PARAMS',
      userAction: 're-run with --new-service <name> --role operator (or admin)',
    });
  }
  for (const role of roles) {
    if (role !== 'admin' && role !== 'operator') {
      throw Object.assign(new Error(`invalid pairing role '${role}'`), { code: 'INVALID_PARAMS' });
    }
  }
  return {
    kind: 'new-service-principal',
    displayName: opts.newService,
    roles: roles.map((role) => ({ role, scope: { kind: 'global' } })),
  };
}
