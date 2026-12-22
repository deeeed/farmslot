// Refuses to freeze an eval case, or start its trial, on a base no host has a native build for.
import type {
  EvalCaseCoverage,
  EvalHostCoverage,
  EvalTaskProfile,
  RunCreateParams,
} from '@farmslot/protocol';

import { loadProjectVars, type RawProjectJson } from '../core/index.js';
import { GatewayMethodError } from '../core/method-error.js';
import {
  physicalDevicePolicyBlocker,
  projectConfigsFromProjects,
} from '../dispatch/slot-scoring.js';
import { loadProjectConfig } from '../fleet/state.js';
import { resolvePinnedProfile } from '../prepare/pinned-prepare.js';
import { isPinnedPrepareRun } from '../projects/pinned-prepare-policy.js';

import { FULL_COMMIT } from './blind-inputs.js';
import {
  dispatchableProjectSlots,
  NATIVE_COVERAGE_HOOK,
  nativeCoverageOn,
  projectReportsNativeCoverage,
} from './native-coverage.js';
import { EVAL_TRIAL_START_VALIDATION_PREFIX } from './trial-validation.js';

const SKIP_HINT = 'or pass nativeCoverage: "skip" to go ahead without the check';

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

/** Platforms whose pinned prepare, with this profile, installs a prebuilt artifact. */
function prebuiltPlatforms(projectJson: RawProjectJson, profile: string | undefined): string[] {
  const pinned = projectJson.prepare?.pinned_profiles;
  if (!pinned) return [];
  const platforms = Array.isArray(pinned) ? ['any'] : Object.keys(pinned);
  return platforms.filter((platform) => installsPrebuilt(projectJson, platform, profile));
}

/**
 * Pinned prepare would install a prebuilt artifact, and the project has no hook to say whether
 * one exists for the base: prepare would only find out after its slow phases. Refused for good,
 * since retrying cannot change the answer.
 */
function unanswerable(prefix: string, project: string, baseSha: string | undefined) {
  return new GatewayMethodError(
    'NATIVE_COVERAGE_UNAVAILABLE',
    `${prefix} project ${project} installs a prebuilt native build for pinned runs but declares no hooks.${NATIVE_COVERAGE_HOOK}, so no host can say whether base ${baseSha ?? 'unknown'} has one before prepare.`,
    {
      userAction: `Declare hooks.${NATIVE_COVERAGE_HOOK} in the project's project.json, choose a prepareProfile whose pinned_kind is "source" to build from source, ${SKIP_HINT}.`,
    },
  );
}

/**
 * Undefined when the case prepares without a prebuilt artifact. `unanswerable` when it would
 * install one but the project declares no coverage hook.
 */
async function guardedCoverage(
  trial: GuardedTrial,
): Promise<GuardedCoverage | 'unanswerable' | undefined> {
  const { project, baseSha } = trial;
  // Proof trials run QA, which pinned prepare excludes.
  if (trial.nativeCoverage === 'skip' || trial.taskProfile === 'proof') return undefined;
  const vars = await loadProjectVars(project);
  const reports = projectReportsNativeCoverage(vars);
  if (!reports && !prebuiltPlatforms(vars.projectJson, trial.prepareProfile).length)
    return undefined;
  const placeable = await placeableSlots(trial);
  if (!placeable.length)
    return unasked(baseSha ?? 'unknown', 'no enabled slot of this project can take it');
  const slots = placeable.filter((slot) =>
    installsPrebuilt(vars.projectJson, slot.platform, trial.prepareProfile),
  );
  if (!slots.length) return undefined;
  if (!reports) return 'unanswerable';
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

/** Freezing a case needs one host that can run it. */
export async function assertCaseNativeCoverage(input: GuardedCase): Promise<void> {
  const coverage = await guardedCoverage(input);
  if (coverage === 'unanswerable')
    throw unanswerable('eval.experiment.create refused:', input.project, input.baseSha);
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
export async function assertTrialNativeCoverage(
  trial: GuardedTrial,
  prefixes = { final: EVAL_TRIAL_START_VALIDATION_PREFIX, retried: 'eval.trial.start refused:' },
): Promise<void> {
  const coverage = await guardedCoverage(trial);
  if (coverage === 'unanswerable') throw unanswerable(prefixes.final, trial.project, trial.baseSha);
  if (!coverage) return;
  const missing = coverage.hosts.some((host) => host.status === 'missing-native-build');
  if (coverage.status === 'covered' && !missing) return;
  const covered = coverage.hosts.filter((host) => host.status === 'covered');
  const machines = [...new Set(covered.map((host) => host.machine))].join(', ');
  throw refusal(
    missing ? prefixes.final : prefixes.retried,
    coverage,
    machines
      ? `Limit slotId or allowedSlots to ${machines}, ${SKIP_HINT}.`
      : `Provision a build for this base, ${SKIP_HINT}.`,
  );
}

/**
 * A pinned run created directly, not through eval.trial.start (which checks its own), passes the
 * same gate before it is created. It has no skip: a source-build prepareProfile is its opt-out.
 */
export async function assertPinnedRunNativeCoverage(
  params: Pick<
    RunCreateParams,
    'project' | 'flowType' | 'lane' | 'startRef' | 'prepareProfile' | 'slotId' | 'allowedSlots'
  >,
): Promise<void> {
  const startRef = params.startRef?.trim();
  if (
    !startRef ||
    !params.lane ||
    !isPinnedPrepareRun({
      lane: params.lane,
      flowType: params.flowType,
      startRef: { requestedRef: startRef },
    })
  )
    return;
  const prefix = 'run.create refused:';
  await assertTrialNativeCoverage(
    {
      project: params.project,
      baseSha: startRef,
      taskProfile: params.flowType === 'dev' ? 'dev' : 'fix-bug',
      prepareProfile: params.prepareProfile?.trim() || undefined,
      slotId: params.slotId,
      allowedSlots: params.allowedSlots,
    },
    { final: prefix, retried: prefix },
  );
}
