// commands/pair-link.ts: deliver a Companion pair link to a device instead of scanning the QR.
// The link holds a single-use code: errors name the target and tool, never the link or argv.

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import { COMPANION_APP_SCHEMES, type CompanionAppScheme } from '@farmslot/protocol';

export interface PairOpenTarget {
  kind: 'ios-simulator' | 'ios-device' | 'android';
  id: string;
}

const BUNDLE_ID_BY_SCHEME: Record<CompanionAppScheme, string> = {
  farmslot: 'net.siteed.farmslot',
  'farmslot-preview': 'net.siteed.farmslot.preview',
  'farmslot-development': 'net.siteed.farmslot.development',
};

export function invalidPairLinkOption(message: string): Error {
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

/** `booted` (any booted simulator), `ios-sim:<udid>`, `ios-device:<id>` or `android:<serial>`. */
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
    return { file: 'xcrun', args: [...launch, '--payload-url', link, BUNDLE_ID_BY_SCHEME[scheme]] };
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
