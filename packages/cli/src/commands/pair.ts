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
  isTailnetGatewayUrl,
  MAX_PAIRING_PROFILES,
  type PairingAuthority,
  type PairingCandidate,
  type PairingCandidatesParams,
  type PairingCandidatesResult,
  type PairingCreateResult,
  type PrincipalListResult,
} from '@farmslot/protocol';

import { bold, cyan, dim, green } from '../colors.js';
import { resolveContext } from '../context.js';
import { createEmitter } from '../envelope.js';
import { withProgress } from '../progress.js';

import { deliverPairLink, parsePairLinkOptions } from './pair-link.js';

const HOSTED_COMMAND_CENTER_BASE = 'https://farmslot.io/cc';

export interface PairOptions {
  principal?: string;
  newService?: string;
  role?: Array<'admin' | 'operator'>;
  plaintext?: boolean;
  lan?: boolean;
  link?: boolean;
  scheme?: string;
  open?: string;
  ttl?: string;
}

export function registerPairCommand(program: Command): void {
  program
    .command('pair')
    .description('Show a QR to pair the mobile companion app for tmux control')
    .option('--principal <principal-id>', 'pair as an existing principal')
    .option('--new-service <display-name>', 'create a service principal when the code is redeemed')
    .option('--role <role...>', 'required role bindings for --new-service')
    .option(
      '--plaintext',
      'generate a plaintext ws://-only QR invitation (for LAN devices without local TLS CA trust)',
    )
    .option('--lan', 'invite LAN addresses only (no Tailscale)')
    .option('--link', 'print a Companion pair link instead of a QR (the link holds the code)')
    .option(
      '--scheme <scheme>',
      'farmslot (default), farmslot-preview or farmslot-development (or preview, development)',
    )
    .option('--open <target>', 'booted, ios-sim:<udid>, ios-device:<id> or android:<serial>')
    .option('--ttl <seconds>', 'code lifetime in seconds (gateway clamps to 30-600)')
    .action(async (opts: PairOptions, cmd: Command) => {
      const { client, output, target } = resolveContext(cmd);
      const emit = createEmitter(output, cmd);
      let authority: PairingAuthority, linkOptions: ReturnType<typeof parsePairLinkOptions>;
      try {
        linkOptions = parsePairLinkOptions(opts);
        authority = await resolvePairingAuthority(opts, () =>
          withProgress(
            'Resolving pairing principal',
            () => client.call<PrincipalListResult>('principal.list', {}),
            !emit.machine,
          ),
        );
      } catch (error) {
        emit.fail(error);
        return;
      }
      const candidateParams = pairingCandidatesParamsForTarget(target.url);
      const { candidates: addresses } = await withProgress(
        'Finding pairing addresses',
        () => client.call<PairingCandidatesResult>('pairing.candidates', candidateParams),
        !emit.machine,
      );
      const qrCandidates = selectQrPairingCandidates(addresses, opts);
      if (qrCandidates.length === 0) {
        emit.fail(noPairingAddressError(opts, addresses));
        return;
      }

      const primaryAddress = qrCandidates[0]!;
      const pairing = await withProgress(
        'Creating pairing code',
        () =>
          client.call<PairingCreateResult>('pairing.create', {
            gatewayUrl: primaryAddress.gatewayUrl,
            profileName: primaryAddress.profileName,
            authority,
            ...(linkOptions.ttlSeconds !== undefined ? { ttlSeconds: linkOptions.ttlSeconds } : {}),
          }),
        !emit.machine,
      );
      const payload = buildGatewayPairingQrPayload(pairing, qrCandidates);
      const profiles = payload.profiles;

      if (linkOptions.link) {
        await deliverPairLink(payload, linkOptions, emit, output);
        return;
      }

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
      const commandCenterUrl = commandCenterUrlForCandidates(qrCandidates);
      if (commandCenterUrl) {
        output.write(`\n  ${bold('Command Center')}  ${cyan(commandCenterUrl)}\n`);
      }
      const directTls = opts.plaintext ? [] : qrCandidates.filter((c) => c.directTls);
      if (directTls.length > 0) {
        output.write(`  ${dim('TLS port')}  ${new URL(directTls[0]!.gatewayUrl).port || '443'}\n`);
      }
      // A `<host>.ts.net` cert from `tailscale cert` is publicly trusted; LAN/IP TLS uses mkcert's CA.
      if (directTls.some((c) => !isTailnetGatewayUrl(c.gatewayUrl))) {
        output.write(
          `${dim('  LAN TLS requires trusting this Mac’s local CA on your phone; re-run with `farmslot pair --plaintext` for LAN-only ws://.')}\n`,
        );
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

export function pairingCandidatesParamsForTarget(targetUrl: string): PairingCandidatesParams {
  try {
    const parsed = new URL(targetUrl);
    if (parsed.protocol === 'ws:' && parsed.port) {
      const port = Number(parsed.port);
      if (Number.isInteger(port) && port > 0 && port <= 65535) {
        return { port };
      }
    }
  } catch {
    // Ignore malformed target URLs; gateway defaults to its own bound listener port.
  }
  return {};
}

/**
 * Keep QR invitations strictly single-transport and within Companion's 16-profile cap:
 * by default, whenever any secure `wss://` candidate exists, exclude plaintext `ws://`
 * fallbacks so a TLS-issued pairing credential is never probed over plaintext; with
 * `--plaintext`, emit strictly `ws://` candidates.
 */
export function selectQrPairingCandidates(
  candidates: readonly PairingCandidate[],
  options: { plaintext?: boolean; lan?: boolean } = {},
): PairingCandidate[] {
  const secure = candidates.filter((candidate) => candidate.gatewayUrl.startsWith('wss://'));
  const transport = options.plaintext
    ? candidates.filter((candidate) => candidate.gatewayUrl.startsWith('ws://'))
    : secure.length > 0
      ? secure
      : candidates;
  // --lan narrows the transport choice; it never trades a wss:// invitation for ws://.
  const chosen = options.lan
    ? transport.filter((candidate) => candidate.kind === 'lan')
    : transport;
  return chosen.slice(0, MAX_PAIRING_PROFILES);
}

export function noPairingAddressError(
  opts: Pick<PairOptions, 'lan' | 'plaintext'>,
  candidates: readonly Pick<PairingCandidate, 'kind'>[],
): Error {
  const hasLan = candidates.some((candidate) => candidate.kind === 'lan');
  const [message, userAction] = opts.lan
    ? [
        hasLan
          ? `No ${opts.plaintext ? 'plaintext ws://' : 'secure'} LAN address found.`
          : 'No gateway address matched --lan (this gateway advertises no LAN address).',
        !hasLan
          ? 'Re-run without --lan to pair over the addresses this gateway does advertise.'
          : opts.plaintext
            ? 'Bind the gateway on a reachable LAN interface, or re-run without --lan.'
            : 'Re-run with --lan --plaintext for a LAN-only ws:// invitation (the code then crosses the LAN unencrypted), or without --lan.',
      ]
    : opts.plaintext
      ? [
          'No reachable plaintext ws:// address found.',
          'Re-run without --plaintext to use the available secure wss:// address, or bind the gateway on a reachable LAN/Tailscale interface.',
        ]
      : [
          'No reachable LAN or Tailscale address found.',
          'Connect to a network, or install and sign in to Tailscale for away-from-LAN pairing, then re-run `farmslot pair`.',
        ];
  return Object.assign(new Error(message), { code: 'NO_PAIRING_ADDRESS', userAction });
}

export function commandCenterUrlForCandidates(
  candidates: readonly Pick<PairingCandidate, 'gatewayUrl' | 'servesUi'>[],
): string | null {
  const secure = candidates.filter((candidate) => candidate.gatewayUrl.startsWith('wss://'));
  if (secure.length === 0) return null;
  const sameOriginUi = secure.find((candidate) => candidate.servesUi !== false);
  if (sameOriginUi) {
    return commandCenterUrlFromGatewayUrl(sameOriginUi.gatewayUrl);
  }
  return hostedCommandCenterUrlFromGatewayUrl(secure[0]!.gatewayUrl);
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
  return `${baseUrl}#connect=${encodeConnectPayload(canonicalWsUrl)}`;
}

function hostedCommandCenterUrlFromGatewayUrl(gatewayUrl: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(gatewayUrl);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'wss:' || !parsed.hostname) return null;
  const portSuffix = parsed.port && parsed.port !== '443' ? `:${parsed.port}` : '';
  const trimmedPath = parsed.pathname.replace(/\/+$/u, '');
  const wsPath = trimmedPath || '/ws';
  const canonicalWsUrl = `wss://${parsed.hostname}${portSuffix}${wsPath}`;
  return `${HOSTED_COMMAND_CENTER_BASE}#connect=${encodeConnectPayload(canonicalWsUrl)}`;
}

function encodeConnectPayload(gatewayUrl: string): string {
  return Buffer.from(JSON.stringify({ v: 1, gatewayUrl }), 'utf8').toString('base64url');
}

export async function resolvePairingAuthority(
  opts: PairOptions,
  listPrincipals: () => Promise<PrincipalListResult>,
): Promise<PairingAuthority> {
  if (opts.principal || opts.newService || opts.role?.length) {
    return pairingAuthority(opts);
  }
  const { principals } = await listPrincipals();
  const nonNodePrincipals = principals.filter((principal) => principal.subject.type !== 'node');
  const activePrincipals = nonNodePrincipals.filter((principal) => principal.roles.length > 0);
  if (nonNodePrincipals.length === 1 && activePrincipals.length === 1) {
    return { kind: 'existing-principal', principalId: activePrincipals[0]!.id };
  }
  // A single-person gateway that also holds service principals still pairs as that person.
  const people = principals.filter((principal) => principal.subject.type === 'person');
  if (people.length === 1 && people[0]!.roles.length > 0) {
    return { kind: 'existing-principal', principalId: people[0]!.id };
  }
  return pairingAuthority(opts);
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
