// The first-run checks of `gateway.doctor`: what an empty farm needs before a chat can start.
import { setTimeout as delay } from 'node:timers/promises';

import {
  formatRunnerAuthUserAction,
  formatRunnerLoginCommand,
} from '@farmslot/agent-runtime/native/auth-error';
import { nativeRunnerLoginSpec } from '@farmslot/agent-runtime/native/registry';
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

function runnerCheck(
  runner: string,
  account: NativeAccountObservation | typeof SILENT | null,
  machine: string | undefined,
): GatewayDoctorCheck {
  const base = { id: `runner:${runner}`, label: runner };
  if (account !== SILENT && account?.login === 'authenticated')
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
        : account.login === 'signed-out'
          ? 'not signed in'
          : `sign-in could not be read (${account.reason ?? 'unknown'})`,
    hint: formatRunnerAuthUserAction(runner, undefined, login),
    signIn: { command: formatRunnerLoginCommand(runner, login), ...(machine ? { machine } : {}) },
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

/** Warnings only: Sessions and Drops work without any one of these. */
export async function setupSection(
  probes = gatewayProbes,
  waitMs = RUNNER_WAIT_MS,
): Promise<GatewayDoctorSection> {
  const machine = probes.machine();
  const [github, ...runners] = await Promise.all([
    probes.github(),
    ...FIRST_RUN_RUNNERS.map(async (runner) =>
      runnerCheck(
        runner,
        await Promise.race([
          probes.runner(runner),
          delay(waitMs, SILENT as typeof SILENT, { ref: false }),
        ]),
        machine,
      ),
    ),
  ]);
  return {
    id: 'setup',
    label: 'First-run setup',
    checks: [...runners, githubCheck(github, machine), voiceCheck(probes.voice())],
  };
}
