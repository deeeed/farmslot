// Refuses to freeze an eval case, or start its trial, on a base no host has a native build for.
import type { EvalCaseCoverage, EvalHostCoverage, EvalTaskProfile } from '@farmslot/protocol';

import { loadProjectVars, type RawProjectJson } from '../core/index.js';
import { GatewayMethodError } from '../core/method-error.js';
import {
  physicalDevicePolicyBlocker,
  projectConfigsFromProjects,
} from '../dispatch/slot-scoring.js';
import { loadProjectConfig } from '../fleet/state.js';
import { resolvePinnedProfile } from '../prepare/pinned-prepare.js';

import { FULL_COMMIT } from './blind-inputs.js';
import {
  dispatchableProjectSlots,
  nativeCoverageOn,
  projectReportsNativeCoverage,
} from './native-coverage.js';
import { EVAL_TRIAL_START_VALIDATION_PREFIX } from './trial-validation.js';

/** Leaves the rest of the 60 s trial-start deadline to admission. */
const GUARD_BUDGET_MS = 40_000;

type GuardedCoverage = EvalCaseCoverage & { detail?: string };

interface GuardedCase {
  project: string;
  baseSha: string | undefined;
  taskProfile: EvalTaskProfile;
  nativeCoverage?: 'skip';
}

export interface GuardedTrial extends GuardedCase {
  prepareProfile?: string;
  /** The one slot the trial is bound to; absent when it can move within `allowedSlots`. */
  slotId?: string;
  allowedSlots?: string[];
}

export function assertNativeCoverageRequest(value: unknown, prefix: string): void {
  if (value !== undefined && value !== 'skip')
    throw new Error(`${prefix} nativeCoverage must be skip`);
}

/** A platform whose pinned prepare installs a prebuilt artifact; a source build needs none. */
function installsPrebuilt(
  projectJson: RawProjectJson,
  platform: string,
  profile: string | undefined,
): boolean {
  try {
    return resolvePinnedProfile(projectJson, platform, profile).kind === 'runway';
  } catch {
    // Not a pinned profile here: prepare refuses the run itself, with its own reason.
    return false;
  }
}

/** Slots the trial could be placed on: automatic selection leaves reserved phones alone. */
async function placeableSlots({ project, slotId, allowedSlots }: GuardedTrial) {
  const allowed = slotId ? [slotId] : allowedSlots;
  const config = await loadProjectConfig(project);
  const policy = {
    projectConfigs: projectConfigsFromProjects(config ? [config] : []),
    pinnedSlotSelection: allowed?.length === 1,
  };
  return (await dispatchableProjectSlots(project)).filter(
    (slot) =>
      (!allowed?.length || allowed.includes(slot.slot)) &&
      !physicalDevicePolicyBlocker(slot, policy),
  );
}

/** No host could be asked; a missing answer is never a pass. */
const unasked = (baseSha: string, detail: string): GuardedCoverage => ({
  id: baseSha,
  baseSha,
  status: 'unverified',
  hosts: [],
  detail,
});

/** Undefined when the case prepares without a prebuilt artifact, or the project cannot tell. */
async function guardedCoverage(trial: GuardedTrial): Promise<GuardedCoverage | undefined> {
  const { project, baseSha } = trial;
  // Proof trials run QA, which pinned prepare excludes.
  if (trial.nativeCoverage === 'skip' || trial.taskProfile === 'proof') return undefined;
  const vars = await loadProjectVars(project);
  if (!projectReportsNativeCoverage(vars)) return undefined;
  const placeable = await placeableSlots(trial);
  if (!placeable.length)
    return unasked(baseSha ?? 'unknown', 'no enabled slot of this project can take it');
  const slots = placeable.filter((slot) =>
    installsPrebuilt(vars.projectJson, slot.platform, trial.prepareProfile),
  );
  if (!slots.length) return undefined;
  if (!baseSha || !FULL_COMMIT.test(baseSha))
    return unasked(baseSha ?? 'unknown', 'the source names no full base commit');
  const result = await nativeCoverageOn(
    vars,
    slots,
    { project, cases: [{ baseSha }] },
    GUARD_BUDGET_MS,
  );
  return result.cases[0];
}

function hostLine(host: EvalHostCoverage): string {
  const reason = [
    host.nativeFingerprint && `native fingerprint ${host.nativeFingerprint}`,
    host.detail?.split('\n')[0],
  ]
    .filter(Boolean)
    .join('; ');
  return `${host.machine} (${host.platform}) ${host.status}${reason ? `: ${reason}` : ''}`;
}

function refusal(prefix: string, coverage: GuardedCoverage, userAction: string) {
  const { hosts, baseSha } = coverage;
  const missing = hosts.some((host) => host.status === 'missing-native-build');
  const uncovered = hosts.filter((host) => host.status !== 'covered').map(hostLine);
  return new GatewayMethodError(
    missing ? 'NATIVE_BUILD_MISSING' : 'NATIVE_COVERAGE_UNVERIFIED',
    `${prefix} ${missing ? 'no native build for' : 'could not verify a native build for'} base ${baseSha}: ${uncovered.join(' | ') || coverage.detail}`,
    { userAction, details: coverage },
  );
}

const SKIP_HINT = 'or pass nativeCoverage: "skip" to go ahead without the check';

/** Freezing a case needs one host that can run it. */
export async function assertCaseNativeCoverage(input: GuardedCase): Promise<void> {
  const coverage = await guardedCoverage(input);
  if (!coverage || coverage.status === 'covered') return;
  throw refusal(
    'eval.experiment.create refused:',
    coverage,
    `Provision a build for this base, choose another case, ${SKIP_HINT}.`,
  );
}

/**
 * Starting a trial needs a covered host, and no host it could land on known to lack the build:
 * slot selection does not look at coverage. A missing build fails a queued cell for good; an
 * unverified one is retried.
 */
export async function assertTrialNativeCoverage(trial: GuardedTrial): Promise<void> {
  const coverage = await guardedCoverage(trial);
  if (!coverage) return;
  const missing = coverage.hosts.some((host) => host.status === 'missing-native-build');
  if (coverage.status === 'covered' && !missing) return;
  const covered = coverage.hosts.filter((host) => host.status === 'covered');
  const machines = [...new Set(covered.map((host) => host.machine))].join(', ');
  throw refusal(
    missing ? EVAL_TRIAL_START_VALIDATION_PREFIX : 'eval.trial.start refused:',
    coverage,
    machines
      ? `Limit slotId or allowedSlots to ${machines}, ${SKIP_HINT}.`
      : `Provision a build for this base, ${SKIP_HINT}.`,
  );
}
