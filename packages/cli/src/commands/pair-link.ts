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

export function parseCompanionScheme(value: string | undefined): CompanionAppScheme {
  const scheme = COMPANION_APP_SCHEMES.find((entry) => entry === (value ?? 'farmslot'));
  if (!scheme) throw invalidPairLinkOption(`Unknown Companion scheme '${value}'.`);
  return scheme;
}

export function parsePairOpenTarget(value: string): PairOpenTarget {
  if (value === 'booted') return { kind: 'ios-simulator', id: 'booted' };
  const [, prefix, id] = /^(ios-sim|ios-device|android):(.+)$/u.exec(value.trim()) ?? [];
  const kind = prefix === 'ios-sim' ? 'ios-simulator' : prefix;
  if (id && (kind === 'ios-simulator' || kind === 'ios-device' || kind === 'android')) {
    return { kind, id };
  }
  throw invalidPairLinkOption(`Unknown --open target '${value}'.`);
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
      args: [...launch, '--payload-url', link, `net.siteed.${scheme.replace('-', '.')}`],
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
  const { file, args } = pairOpenCommand(target, link, scheme);
  try {
    await promisify(execFile)(file, args, { timeout: 30_000 });
  } catch (error) {
    // The child error repeats the argv (and the link's code); report only its exit status.
    const status = (error as { code?: unknown }).code;
    throw Object.assign(
      new Error(
        `Could not open the pair link on ${describePairOpenTarget(target)} (${file} exited ${String(status ?? 'with an error')}).`,
      ),
      {
        code: 'PAIR_LINK_OPEN_FAILED',
        userAction: `Check that the ${describePairOpenTarget(target)} is connected and has the Companion build for this scheme installed, then re-run \`farmslot pair --link --open\` for a fresh code.`,
      },
    );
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
