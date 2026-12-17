// commands/pair-link.ts: deliver a Companion pair link to a device instead of scanning the QR.
// The link holds a single-use code: errors name the target and tool, never the link or argv.

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import {
  buildGatewayPairingLink,
  COMPANION_APP_SCHEMES,
  type CompanionAppScheme,
  type GatewayPairingQrPayload,
} from '@farmslot/protocol';

import { dim } from '../colors.js';
import type { EnvelopeEmitter } from '../envelope.js';
import type { OutputContext } from '../output.js';

import type { PairOptions } from './pair.js';

export interface PairOpenTarget {
  kind: 'ios-simulator' | 'ios-device' | 'android';
  id: string;
}

function invalidPairLinkOption(message: string): Error {
  return Object.assign(new Error(message), {
    code: 'INVALID_PARAMS',
    userAction:
      'Re-run with --scheme farmslot|farmslot-preview|farmslot-development, --open booted|ios-sim:<udid>|ios-device:<id>|android:<serial> and --ttl 30-600.',
  });
}

/** Accepts a full scheme or its variant name (`development` -> `farmslot-development`). */
export function parseCompanionScheme(value: string | undefined): CompanionAppScheme {
  const wanted = value ?? 'farmslot';
  const scheme = COMPANION_APP_SCHEMES.find(
    (entry) => entry === wanted || entry === `farmslot-${wanted}`,
  );
  if (!scheme) {
    const valid = COMPANION_APP_SCHEMES.join(', ');
    throw invalidPairLinkOption(`Unknown Companion scheme '${value}'. Valid schemes: ${valid}.`);
  }
  return scheme;
}

export function parsePairOpenTarget(value: string): PairOpenTarget {
  if (value.trim() === 'booted') return { kind: 'ios-simulator', id: 'booted' };
  const [, prefix, id] = /^(ios-sim|ios-device|android):(.+)$/u.exec(value.trim()) ?? [];
  const kind = prefix === 'ios-sim' ? 'ios-simulator' : prefix;
  if (id && (kind === 'ios-simulator' || kind === 'ios-device' || kind === 'android')) {
    return { kind, id };
  }
  throw invalidPairLinkOption(`Unknown --open target '${value}'.`);
}

function companionBundleId(scheme: CompanionAppScheme): string {
  return `net.siteed.${scheme.replace('-', '.')}`;
}

/**
 * A fresh simulator asks "Open in '<app>'?" on the first `simctl openurl` of a scheme; recording
 * the approval first (as the simulator does once a person taps Open) lets the link land unattended.
 */
export function schemeApprovalCommand(
  target: PairOpenTarget,
  scheme: CompanionAppScheme,
): { file: string; args: string[] } | null {
  if (target.kind !== 'ios-simulator') return null;
  const key = `com.apple.CoreSimulator.CoreSimulatorBridge-->${scheme}`;
  const write = ['defaults', 'write', 'com.apple.launchservices.schemeapproval', key];
  return {
    file: 'xcrun',
    args: ['simctl', 'spawn', target.id, ...write, '-string', companionBundleId(scheme)],
  };
}

export function pairOpenCommand(
  target: PairOpenTarget,
  link: string,
  scheme: CompanionAppScheme,
): { file: string; args: string[] } {
  if (target.kind === 'ios-simulator') {
    return { file: 'xcrun', args: ['simctl', 'openurl', target.id, link] };
  }
  if (target.kind === 'ios-device') {
    const launch = ['devicectl', 'device', 'process', 'launch', '--device', target.id];
    return {
      file: 'xcrun',
      args: [...launch, '--payload-url', link, companionBundleId(scheme)],
    };
  }
  const view = ['shell', 'am', 'start', '-a', 'android.intent.action.VIEW', '-d', link];
  return { file: 'adb', args: ['-s', target.id, ...view] };
}

const TARGET_NAMES = {
  'ios-simulator': 'iOS simulator',
  'ios-device': 'iPhone',
  android: 'Android',
};

export function describePairOpenTarget(target: PairOpenTarget): string {
  return `${TARGET_NAMES[target.kind]} ${target.id}`;
}

export async function openPairingLink(
  target: PairOpenTarget,
  link: string,
  scheme: CompanionAppScheme,
): Promise<void> {
  const approval = schemeApprovalCommand(target, scheme);
  const { file, args } = pairOpenCommand(target, link, scheme);
  try {
    if (approval) await promisify(execFile)(approval.file, approval.args, { timeout: 15_000 });
    await promisify(execFile)(file, args, { timeout: 30_000 });
  } catch (error) {
    // The child error repeats the argv (and the link's code); report only its exit status.
    const where = describePairOpenTarget(target);
    const status = String((error as { code?: unknown }).code ?? 'with an error');
    const message = `Could not open the pair link on ${where} (${file} exited ${status}).`;
    throw Object.assign(new Error(message), {
      code: 'PAIR_LINK_OPEN_FAILED',
      userAction: `Check that the ${where} is connected and has the Companion build for this scheme installed, then re-run the same \`farmslot pair\` command for a fresh code.`,
    });
  }
}

export function parsePairLinkOptions(opts: Pick<PairOptions, 'link' | 'scheme' | 'open' | 'ttl'>) {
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

export async function deliverPairLink(
  payload: GatewayPairingQrPayload,
  { openTarget, scheme }: ReturnType<typeof parsePairLinkOptions>,
  emit: EnvelopeEmitter,
  output: OutputContext,
): Promise<void> {
  const link = buildGatewayPairingLink(payload, scheme);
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
  output.write(`${link}\n${dim(`  ${note} ${payload.profiles[0]?.expiresAt}`)}\n`);
}
