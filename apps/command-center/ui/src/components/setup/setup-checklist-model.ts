// What the first-run checklist shows, from the `setup` section of the gateway doctor.
import type {
  CredentialListResult,
  GatewayDoctorCheck,
  GatewayDoctorSection,
} from '@farmslot/protocol';

export type SetupStepId = 'runner' | 'github' | 'microphone' | 'companion' | 'farm';
export type SetupStepState = 'ready' | 'todo' | 'checking';

export interface SetupStep {
  id: SetupStepId;
  title: string;
  why: string;
  state: SetupStepState;
  /** Doctor checks listed under the step. */
  checks: readonly GatewayDoctorCheck[];
}

export interface SetupFacts {
  /** Undefined until the gateway has answered. */
  section?: GatewayDoctorSection;
  microphoneWorks: boolean;
  /** Undefined until the gateway has answered. */
  pairedDevices?: number;
}

const passes = ({ ok, warn }: GatewayDoctorCheck) => ok && !warn;

export function pairedDeviceCount({ credentials }: CredentialListResult): number {
  return credentials.filter(({ origin, revokedAt }) => origin === 'paired' && !revokedAt).length;
}

/** Every step of an empty farm, in the order they help. One signed-in runner is enough. */
export function setupSteps({ section, microphoneWorks, pairedDevices }: SetupFacts): SetupStep[] {
  const checks = section?.checks ?? [];
  const runners = checks.filter(({ id }) => id.startsWith('runner:'));
  const github = checks.filter(({ id }) => id === 'github');
  const state = (ready: boolean, known: boolean): SetupStepState =>
    ready ? 'ready' : known ? 'todo' : 'checking';
  return [
    {
      id: 'runner',
      title: 'Sign in to an agent',
      why: 'Sessions run on your own Claude, Codex or Pi account. One is enough.',
      state: state(runners.some(passes), Boolean(section)),
      checks: runners,
    },
    {
      id: 'github',
      title: 'Connect GitHub',
      why: 'PRs reads your pull requests through the gh CLI.',
      state: state(github.some(passes), Boolean(section)),
      checks: github,
    },
    {
      id: 'microphone',
      title: 'Test your microphone',
      why: 'Records 2 seconds, then checks speech-to-text.',
      state: state(microphoneWorks, true),
      checks: checks.filter(({ id }) => id === 'voice'),
    },
    {
      id: 'companion',
      title: 'Pair your phone',
      why: 'Follow and answer sessions from Companion.',
      state: state(Boolean(pairedDevices), pairedDevices !== undefined),
      checks: [],
    },
    {
      id: 'farm',
      title: 'Import a farm pack',
      why: 'Unlocks Runs, Fleet and the other farm tabs.',
      state: 'todo',
      checks: [],
    },
  ];
}

/** Sessions need every step but the farm, which stays optional. */
export function setupBlockers(steps: readonly SetupStep[]): SetupStep[] {
  return steps.filter(({ id, state }) => id !== 'farm' && state !== 'ready');
}
