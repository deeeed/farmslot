// Refuses to freeze an eval case, or start its trial, on a base no host has a native build for.
import type {
  EvalCaseCoverage,
  EvalHostCoverage,
  EvalTaskProfile,
  RunCreateParams,
  SlotStatus,
} from '@farmslot/protocol';

import { withFarmGitConfig } from '../core/farm-git.js';
import { execOnSlot, loadProjectVars, loadSlotVars, type RawProjectJson } from '../core/index.js';
import { GatewayMethodError } from '../core/method-error.js';
import {
  physicalDevicePolicyBlocker,
  projectConfigsFromProjects,
} from '../dispatch/slot-scoring.js';
import { loadProjectConfig } from '../fleet/state.js';
import { resolvePinnedProfile } from '../prepare/pinned-prepare.js';
import { isPinnedPrepareRun } from '../projects/pinned-prepare-policy.js';
import { peekStartRefCommit } from '../projects/start-ref-resolution.js';
import { resolveRunLane } from '../runs/store/classification.js';
import type { MachineSources } from '../sources/machine-sources.js';

import { FULL_COMMIT } from './blind-inputs.js';
import {
  dispatchableProjectSlots,
  NATIVE_COVERAGE_HOOK,
  nativeCoverageOn,
  projectReportsNativeCoverage,
} from './native-coverage.js';
import { EVAL_TRIAL_START_VALIDATION_PREFIX } from './trial-validation.js';

/** How a caller phrases its refusals: the prefix, and its own way past the check. */
interface RefusalWording {
  /** Prefix of a refusal retrying cannot change. */
  final: string;
  /** Prefix of a refusal a later attempt may pass. */
  retried: string;
  optOut: string;
}

const SKIP_HINT = 'or pass nativeCoverage: "skip" to go ahead without the check';
const CASE_WORDING: RefusalWording = {
  final: 'eval.experiment.create refused:',
  retried: 'eval.experiment.create refused:',
  optOut: SKIP_HINT,
};
const TRIAL_WORDING: RefusalWording = {
  final: EVAL_TRIAL_START_VALIDATION_PREFIX,
  retried: 'eval.trial.start refused:',
  optOut: SKIP_HINT,
};
/** run.create has no skip: a source-build profile is its opt-out. */
const RUN_WORDING: RefusalWording = {
  final: 'run.create refused:',
  retried: 'run.create refused:',
  optOut: 'or choose a prepareProfile whose pinned_kind is "source"',
};

/** Refusals of a queued run that no later attempt can pass. */
export function isPermanentCoverageRefusal(err: unknown): err is GatewayMethodError {
  return (
    err instanceof GatewayMethodError &&
    (err.code === 'NATIVE_BUILD_MISSING' || err.code === 'NATIVE_COVERAGE_UNAVAILABLE')
  );
}

/** Leaves the rest of the 60 s trial-start deadline to admission. */
const GUARD_BUDGET_MS = 40_000;
const RESOLVE_TIMEOUT_MS = 15_000;

type PinnedRunRequest = Pick<
  RunCreateParams,
  | 'project'
  | 'flowType'
  | 'mode'
  | 'lane'
  | 'startRef'
  | 'prepareProfile'
  | 'slotId'
  | 'allowedSlots'
  | 'requiredCapabilities'
>;

type GuardedCoverage = EvalCaseCoverage & { detail?: string };

interface GuardedCase {
  project: string;
  /** The base commit; a run's start ref may instead name it by branch, tag or short SHA. */
  baseSha: string | undefined;
  taskProfile: EvalTaskProfile;
  nativeCoverage?: 'skip';
}

export interface GuardedTrial extends GuardedCase {
  prepareProfile?: string;
  /** The one slot the trial is bound to; absent when it can move within `allowedSlots`. */
  slotId?: string;
  allowedSlots?: string[];
  /** A slot the caller named: tried even when automatic selection would leave it alone. */
  namedSlotId?: string;
  requiredCapabilities?: readonly string[];
  /** Reads one machine's own project configuration, when machines can differ. */
  inMachine?: MachineSources;
  /** Ask a host which commit `baseSha` names when it is not a full SHA. */
  resolveBase?: true;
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

/**
 * Slots the trial could be placed on. Automatic selection leaves reserved phones and manual slots
 * alone; a slot the caller named is tried anyway.
 */
async function placeableSlots(trial: GuardedTrial) {
  const { project, slotId, allowedSlots, namedSlotId, requiredCapabilities } = trial;
  const allowed = slotId ? [slotId] : allowedSlots;
  const named = slotId ?? namedSlotId ?? (allowed?.length === 1 ? allowed[0] : undefined);
  const config = await loadProjectConfig(project);
  const policy = {
    projectConfigs: projectConfigsFromProjects(config ? [config] : []),
    requiredCapabilities,
  };
  return (await dispatchableProjectSlots(project)).filter(
    (slot) =>
      (!allowed?.length || allowed.includes(slot.slot)) &&
      (slot.slot === named ||
        (slot.lifecycle !== 'manual' && !physicalDevicePolicyBlocker(slot, policy))),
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
function unanswerable(wording: RefusalWording, project: string, baseSha: string | undefined) {
  return new GatewayMethodError(
    'NATIVE_COVERAGE_UNAVAILABLE',
    `${wording.final} project ${project} installs a prebuilt native build for pinned runs but declares no hooks.${NATIVE_COVERAGE_HOOK}, so no host can say whether base ${baseSha ?? 'unknown'} has one before prepare.`,
    {
      userAction: `Declare hooks.${NATIVE_COVERAGE_HOOK} in the project's project.json, choose a prepareProfile whose pinned_kind is "source" to build from source${wording === RUN_WORDING ? '' : `, ${wording.optOut}`}.`,
    },
  );
}

/**
 * The commit a start ref names. One slot per host is asked; hosts that disagree (the branch moved
 * between two answers) name none, since each could prepare a different commit.
 */
async function namedCommit(slots: SlotStatus[], ref: string): Promise<string | undefined> {
  const hosts = new Map(slots.map((slot) => [slot.machine, slot.slot]));
  const answers = await Promise.all(
    [...hosts.values()].map(async (slotId) => {
      try {
        const vars = await loadSlotVars(slotId);
        return await peekStartRefCommit({
          repo: vars.remoteRepo,
          requestedRef: ref,
          exec: (command) =>
            execOnSlot(vars, withFarmGitConfig(command), { timeout: RESOLVE_TIMEOUT_MS }),
        });
      } catch (error) {
        // An unreachable host is not an answer; with none, the base stays unverified.
        console.warn(`[native-coverage] ${slotId} could not resolve ${ref}: ${String(error)}`);
        return undefined;
      }
    }),
  );
  const commits = new Set(answers.filter((answer) => answer !== undefined));
  return commits.size === 1 ? [...commits][0] : undefined;
}

type CoverageAnswer = GuardedCoverage | 'unanswerable' | undefined;

/**
 * Undefined when the case prepares without a prebuilt artifact. `unanswerable` when it would
 * install one but the project declares no coverage hook. Read under the project configuration in
 * scope, for slots that share it.
 */
async function coverageUnder(
  trial: GuardedTrial,
  placeable: SlotStatus[],
  namedBase: () => Promise<string | undefined>,
): Promise<CoverageAnswer> {
  const { project } = trial;
  const vars = await loadProjectVars(project);
  const reports = projectReportsNativeCoverage(vars);
  if (!reports && !prebuiltPlatforms(vars.projectJson, trial.prepareProfile).length)
    return undefined;
  if (!placeable.length)
    return unasked(trial.baseSha ?? 'unknown', 'no enabled slot of this project can take it');
  const slots = placeable.filter((slot) =>
    installsPrebuilt(vars.projectJson, slot.platform, trial.prepareProfile),
  );
  if (!slots.length) return undefined;
  if (!reports) return 'unanswerable';
  const baseSha = await namedBase();
  if (!baseSha)
    return unasked(
      trial.baseSha ?? 'unknown',
      trial.resolveBase
        ? 'the start ref does not name one commit on the hosts that answered'
        : 'the source names no full base commit',
    );
  const result = await nativeCoverageOn(
    vars,
    slots,
    { project, cases: [{ baseSha }] },
    GUARD_BUDGET_MS,
  );
  return result.cases[0];
}

/** {@link coverageUnder} for every machine, each under its own sources when they can differ. */
async function guardedCoverage(trial: GuardedTrial): Promise<CoverageAnswer> {
  const { baseSha, inMachine } = trial;
  // Proof trials run QA, which pinned prepare excludes.
  if (trial.nativeCoverage === 'skip' || trial.taskProfile === 'proof') return undefined;
  const placeable = await placeableSlots(trial);
  let named: Promise<string | undefined> | undefined;
  const namedBase = () =>
    (named ??=
      !baseSha || FULL_COMMIT.test(baseSha)
        ? Promise.resolve(baseSha)
        : trial.resolveBase
          ? namedCommit(placeable, baseSha)
          : Promise.resolve(undefined));
  if (!inMachine || !placeable.length) return coverageUnder(trial, placeable, namedBase);
  const answers = await Promise.all(
    [...new Set(placeable.map((slot) => slot.machine))].map(
      async (machine): Promise<CoverageAnswer> => {
        const slots = placeable.filter((slot) => slot.machine === machine);
        try {
          return await inMachine(machine, () => coverageUnder(trial, slots, namedBase));
        } catch (error) {
          // Its sources do not resolve, so it cannot take the run now; it is no evidence of a build.
          const detail = `${machine}: ${error instanceof Error ? error.message : String(error)}`;
          return unasked(baseSha ?? 'unknown', detail);
        }
      },
    ),
  );
  if (answers.includes('unanswerable')) return 'unanswerable';
  const asked = answers.filter((answer) => answer !== undefined && answer !== 'unanswerable');
  if (!asked.length) return undefined;
  const hosts = asked.flatMap((answer) => answer.hosts);
  const best = asked.find((answer) => answer.status === 'covered') ?? asked[0]!;
  const details = asked.flatMap((answer) => answer.detail ?? []);
  return { ...best, hosts, ...(details.length ? { detail: details.join(' | ') } : {}) };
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

function refusal(wording: RefusalWording, coverage: GuardedCoverage, userAction: string) {
  const { hosts, baseSha } = coverage;
  const missing = hosts.some((host) => host.status === 'missing-native-build');
  const uncovered = hosts.filter((host) => host.status !== 'covered').map(hostLine);
  return new GatewayMethodError(
    missing ? 'NATIVE_BUILD_MISSING' : 'NATIVE_COVERAGE_UNVERIFIED',
    `${missing ? wording.final : wording.retried} ${missing ? 'no native build for' : 'could not verify a native build for'} base ${baseSha}: ${[...uncovered, coverage.detail].filter(Boolean).join(' | ')}`,
    { userAction, details: coverage },
  );
}

/** Freezing a case needs one host that can run it. */
export async function assertCaseNativeCoverage(input: GuardedCase): Promise<void> {
  const coverage = await guardedCoverage(input);
  if (coverage === 'unanswerable') throw unanswerable(CASE_WORDING, input.project, input.baseSha);
  if (!coverage || coverage.status === 'covered') return;
  throw refusal(
    CASE_WORDING,
    coverage,
    `Provision a build for this base, choose another case, ${SKIP_HINT}.`,
  );
}

/**
 * The slot a queued run stays on. One that loses its claim selects again within a wider allowlist,
 * even when it named a slot, so only a lone choice is bound.
 */
export function boundSlotId(
  allowedSlots: string[] | undefined,
  requestedSlotId: string | null | undefined,
): string | undefined {
  return allowedSlots && allowedSlots.length > 1 ? undefined : (requestedSlotId ?? undefined);
}

/**
 * Starting a trial needs a covered host, and no host it could land on known to lack the build:
 * slot selection does not look at coverage. A missing build fails a queued cell for good; an
 * unverified one is retried.
 */
export async function assertTrialNativeCoverage(
  trial: GuardedTrial,
  wording = TRIAL_WORDING,
): Promise<void> {
  const coverage = await guardedCoverage(trial);
  if (coverage === 'unanswerable') throw unanswerable(wording, trial.project, trial.baseSha);
  if (!coverage) return;
  const missing = coverage.hosts.some((host) => host.status === 'missing-native-build');
  if (coverage.status === 'covered' && !missing) return;
  const covered = coverage.hosts.filter((host) => host.status === 'covered');
  const machines = [...new Set(covered.map((host) => host.machine))].join(', ');
  throw refusal(
    wording,
    coverage,
    machines
      ? `Limit slotId or allowedSlots to ${machines}, ${wording.optOut}.`
      : `Provision a build for this base, ${wording.optOut}.`,
  );
}

/**
 * A pinned run created directly, not through eval.trial.start (which checks its own), passes the
 * same gate before it is created. Every slot it could land on is checked, not only the planned
 * one. A queued run's `params.slotId` is only where the queue put it; `callerRequest` holds what
 * was asked for.
 */
export async function assertPinnedRunNativeCoverage(
  params: PinnedRunRequest,
  {
    callerRequest,
    inMachine,
  }: { callerRequest?: Pick<RunCreateParams, 'slotId'>; inMachine?: MachineSources } = {},
): Promise<void> {
  const { flowType, project, allowedSlots, requiredCapabilities } = params;
  const requestedRef = params.startRef?.trim();
  const lane = resolveRunLane(params.mode, params.lane);
  if (!requestedRef || !isPinnedPrepareRun({ lane, flowType, startRef: { requestedRef } })) return;
  await assertTrialNativeCoverage(
    {
      project,
      baseSha: requestedRef,
      resolveBase: true,
      taskProfile: flowType === 'dev' ? 'dev' : 'fix-bug',
      prepareProfile: params.prepareProfile?.trim() || undefined,
      slotId: callerRequest ? boundSlotId(allowedSlots, callerRequest.slotId) : params.slotId,
      namedSlotId: callerRequest?.slotId,
      allowedSlots,
      requiredCapabilities,
      inMachine,
    },
    RUN_WORDING,
  );
}
