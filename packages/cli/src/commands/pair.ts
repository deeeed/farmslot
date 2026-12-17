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
  buildGatewayPairingLink,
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

import {
  describePairOpenTarget,
  invalidPairLinkOption,
  openPairingLink,
  parseCompanionScheme,
  parsePairOpenTarget,
} from './pair-link.js';

const HOSTED_COMMAND_CENTER_BASE = 'https://farmslot.io/cc';

export interface PairOptions {
  principal?: string;
  newService?: string;
  role?: Array<'admin' | 'operator'>;
  plaintext?: boolean;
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
    .option('--link', 'print a Companion pair link instead of a QR (the link holds the code)')
    .option('--scheme <scheme>', 'farmslot (default), farmslot-preview or farmslot-development')
    .option('--open <target>', 'booted, ios-sim:<udid>, ios-device:<id> or android:<serial>')
    .option('--ttl <seconds>', 'code lifetime in seconds (gateway clamps to 30-600)')
    .action(async (opts: PairOptions, cmd: Command) => {
      const { client, output, target } = resolveContext(cmd);
      const emit = createEmitter(output, cmd);
      let authority: PairingAuthority;
      let linkOptions: ReturnType<typeof parsePairLinkOptions>;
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
      const qrCandidates = selectQrPairingCandidates(addresses, { plaintext: opts.plaintext });
      if (qrCandidates.length === 0) {
        emit.fail(
          opts.plaintext
            ? Object.assign(new Error('No reachable plaintext ws:// address found.'), {
                code: 'NO_PAIRING_ADDRESS',
                userAction:
                  'Re-run without --plaintext to use the available secure wss:// address, or bind the gateway on a reachable LAN/Tailscale interface.',
              })
            : Object.assign(new Error('No reachable LAN or Tailscale address found.'), {
                code: 'NO_PAIRING_ADDRESS',
                userAction:
                  'Connect to a network, or install and sign in to Tailscale for away-from-LAN pairing, then re-run `farmslot pair`.',
              }),
        );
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
        const link = buildGatewayPairingLink(payload, linkOptions.scheme);
        const { openTarget, scheme } = linkOptions;
        const opened = openTarget ? describePairOpenTarget(openTarget) : null;
        try {
          if (openTarget) await openPairingLink(openTarget, link, scheme);
        } catch (error) {
          emit.fail(error);
          return;
        }
        if (emit.machine) {
          emit.ok({ link, scheme, opened, payload });
          return;
        }
        const note = `${opened ? `opened on ${opened}; ` : ''}single-use, expires`;
        output.write(`${link}\n${dim(`  ${note} ${profiles[0]?.expiresAt}`)}\n`);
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

export function parsePairLinkOptions(opts: PairOptions) {
  const ttlSeconds = opts.ttl === undefined ? undefined : Number(opts.ttl);
  if (ttlSeconds !== undefined && !(Number.isInteger(ttlSeconds) && ttlSeconds > 0)) {
    throw invalidPairLinkOption(`--ttl must be a whole number of seconds, got '${opts.ttl}'`);
  }
  return {
    link: Boolean(opts.link || opts.open || opts.scheme),
    scheme: parseCompanionScheme(opts.scheme),
    openTarget: opts.open ? parsePairOpenTarget(opts.open) : null,
    ttlSeconds,
  };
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
  options: { plaintext?: boolean } = {},
): PairingCandidate[] {
  if (options.plaintext) {
    return candidates
      .filter((candidate) => candidate.gatewayUrl.startsWith('ws://'))
      .slice(0, MAX_PAIRING_PROFILES);
  }
  const secure = candidates.filter((candidate) => candidate.gatewayUrl.startsWith('wss://'));
  const chosen = secure.length > 0 ? secure : candidates;
  return chosen.slice(0, MAX_PAIRING_PROFILES);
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
