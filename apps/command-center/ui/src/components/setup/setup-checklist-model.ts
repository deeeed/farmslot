// What the first-run checklist shows, from the `setup` section of the gateway doctor.
import type { GatewayDoctorCheck, GatewayDoctorSection } from '@farmslot/protocol';

export type SetupStepId = 'runner' | 'github' | 'microphone' | 'companion' | 'farm';
/** `unknown`: the gateway could not say. */
export type SetupStepState = 'ready' | 'todo' | 'checking' | 'unknown';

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
  /** The gateway was asked and gave no answer. */
  unanswered?: boolean;
  microphoneWorks: boolean;
}

const passes = ({ ok, warn }: GatewayDoctorCheck) => ok && !warn;

/** Every step of an empty farm, in the order they help. One signed-in runner is enough. */
export function setupSteps({ section, unanswered, microphoneWorks }: SetupFacts): SetupStep[] {
  const checks = section?.checks ?? [];
  const only = (prefix: string) => checks.filter(({ id }) => id.startsWith(prefix));
  const state = (found: readonly GatewayDoctorCheck[]): SetupStepState => {
    if (found.some(passes)) return 'ready';
    if (found.length) return 'todo';
    return section || unanswered ? 'unknown' : 'checking';
  };
  const [runners, github, companion] = [only('runner:'), only('github'), only('companion')];
  return [
    {
      id: 'runner',
      title: 'Sign in to an agent',
      why: 'Sessions run on your own Claude, Codex or Pi account. One is enough.',
      state: state(runners),
      checks: runners,
    },
    {
      id: 'github',
      title: 'Connect GitHub',
      why: 'PRs reads your pull requests through the gh CLI.',
      state: state(github),
      checks: github,
    },
    {
      id: 'microphone',
      title: 'Test your microphone',
      why: 'Records 2 seconds, then checks speech-to-text.',
      state: microphoneWorks ? 'ready' : 'todo',
      checks: only('voice'),
    },
    {
      id: 'companion',
      title: 'Pair your phone',
      why: 'Follow and answer sessions from Companion.',
      state: state(companion),
      checks: companion,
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
