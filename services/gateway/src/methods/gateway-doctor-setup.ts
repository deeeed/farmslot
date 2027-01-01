// The first-run checks of `gateway.doctor`: what an empty farm needs before a chat can start.
import { setTimeout as delay } from 'node:timers/promises';

import {
  formatRunnerAuthUserAction,
  formatRunnerLoginCommand,
} from '@farmslot/agent-runtime/native/auth-error';
import { nativeRunnerLoginSpec } from '@farmslot/agent-runtime/native/registry';
import { activePersonSession, type CredentialStore } from '@farmslot/credential-store';
import type {
  ConfigGitHubAccountsResult,
  GatewayDoctorCheck,
  GatewayDoctorSection,
  GatewayVoiceSttCapability,
  NativeAccountObservation,
} from '@farmslot/protocol';

import { isLocal } from '../core/locality.js';
import { getAllNodes } from '../fleet/machine-registry.js';
import { gatewayGitHubAccounts } from '../integrations/github-accounts.js';
import { observeNativeRunnerAuth } from '../runners/native/auth-preflight.js';
import { getGatewayVoiceSttCapability } from '../voice/stt-config.js';

/** The runners a first session is offered on; one signed in is enough. */
const FIRST_RUN_RUNNERS = ['claude', 'codex', 'pi'] as const;
/** A CLI that hangs must not hold back the answers of the others. */
const RUNNER_WAIT_MS = 10_000;
const SILENT = 'no-answer';
const GITHUB_LOGIN = 'gh auth login --hostname github.com';

export interface SetupProbes {
  runner(runner: string): Promise<NativeAccountObservation | null>;
  github(): Promise<ConfigGitHubAccountsResult>;
  voice(): GatewayVoiceSttCapability;
  /** The connected node on the gateway's own machine. */
  machine(): string | undefined;
}

const gatewayProbes: SetupProbes = {
  runner: (runner) => observeNativeRunnerAuth({ runner, executionNodeId: 'local' }),
  github: () => gatewayGitHubAccounts(true),
  voice: () => getGatewayVoiceSttCapability(),
  machine: () => getAllNodes().find(({ machine }) => isLocal(undefined, machine))?.machine,
};

async function answerWithin<T>(answer: Promise<T>, waitMs: number): Promise<T | typeof SILENT> {
  const wait = new AbortController();
  try {
    return await Promise.race([
      answer,
      delay(waitMs, SILENT as typeof SILENT, { signal: wait.signal }),
    ]);
  } finally {
    wait.abort();
  }
}

function runnerCheck(
  runner: string,
  account: NativeAccountObservation | typeof SILENT | null,
  machine: string | undefined,
): GatewayDoctorCheck {
  const base = { id: `runner:${runner}`, label: runner };
  const expired = account !== SILENT && account?.authHealth === 'expired';
  if (account !== SILENT && account?.login === 'authenticated' && !expired)
    return { ...base, ok: true, detail: account.identity?.email ?? 'signed in' };
  if (account !== SILENT && !account?.installed)
    return {
      ...base,
      ok: true,
      warn: true,
      detail: 'not installed on the gateway machine',
      hint: `Install the ${runner} CLI, then check again.`,
    };
  const login = nativeRunnerLoginSpec(runner);
  return {
    ...base,
    ok: true,
    warn: true,
    detail:
      account === SILENT
        ? 'did not answer in time'
        : expired
          ? 'the sign-in has expired'
          : account.login === 'signed-out'
            ? 'not signed in'
            : `sign-in could not be read (${account.reason ?? 'unknown'})`,
    hint: formatRunnerAuthUserAction(runner, undefined, login),
    signIn: {
      command: formatRunnerLoginCommand(runner, login),
      // A CLI without a login command signs in from its own prompt.
      ...(login?.loginArgs.length === 0 ? { next: '/login' } : {}),
      ...(machine ? { machine } : {}),
    },
  };
}

function githubCheck(
  { accounts, error }: ConfigGitHubAccountsResult,
  machine: string | undefined,
): GatewayDoctorCheck {
  const base = { id: 'github', label: 'GitHub CLI' };
  if (accounts.length > 0)
    return { ...base, ok: true, detail: accounts.map(({ login }) => login).join(', ') };
  return {
    ...base,
    ok: true,
    warn: true,
    detail: error ?? 'no GitHub account is signed in',
    hint: `Run \`${GITHUB_LOGIN}\` on the gateway machine.`,
    signIn: { command: GITHUB_LOGIN, ...(machine ? { machine } : {}) },
  };
}

function voiceCheck({ enabled, provider, model }: GatewayVoiceSttCapability): GatewayDoctorCheck {
  const base = { id: 'voice', label: 'Gateway speech-to-text', ok: true };
  return enabled
    ? { ...base, detail: [provider, model].filter(Boolean).join(' · ') || 'configured' }
    : {
        ...base,
        warn: true,
        detail: 'not set up; dictation can still run on this device',
        hint: 'Set FARMSLOT_VOICE_STT_ENABLED=1 and a FARMSLOT_VOICE_STT_URL on the gateway.',
      };
}

/**
 * Devices signed in through Companion: a person gets a device session, a service a paired
 * credential. A node is enrolled with a paired credential too, and is no phone.
 */
export function pairedDevices(store: CredentialStore, now = Date.now()): string[] {
  const services = new Set(
    store.principals.filter(({ subject }) => subject.type === 'service').map(({ id }) => id),
  );
  return [
    ...store.personSessions
      .filter(
        ({ id, deviceKind }) => deviceKind === 'companion' && activePersonSession(store, id, now),
      )
      .map(({ deviceName }) => deviceName),
    ...store.credentials
      .filter(
        ({ origin, revokedAt, principalId }) =>
          origin === 'paired' && !revokedAt && services.has(principalId),
      )
      .map(({ displayName }) => displayName),
  ];
}

function companionCheck(devices: readonly string[]): GatewayDoctorCheck {
  const base = { id: 'companion', label: 'Companion', ok: true };
  return devices.length
    ? { ...base, detail: devices.join(', ') }
    : { ...base, warn: true, detail: 'no phone is paired' };
}

/** Warnings only: Sessions and Drops work without any one of these. */
export async function setupSection(
  store?: CredentialStore,
  probes = gatewayProbes,
  waitMs = RUNNER_WAIT_MS,
): Promise<GatewayDoctorSection> {
  const machine = probes.machine();
  const [github, ...runners] = await Promise.all([
    probes.github(),
    ...FIRST_RUN_RUNNERS.map(async (runner) =>
      runnerCheck(runner, await answerWithin(probes.runner(runner), waitMs), machine),
    ),
  ]);
  return {
    id: 'setup',
    label: 'First-run setup',
    checks: [
      ...runners,
      githubCheck(github, machine),
      voiceCheck(probes.voice()),
      ...(store ? [companionCheck(pairedDevices(store))] : []),
    ],
  };
}
