import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { isAbsolute, relative, sep } from 'node:path';

import {
  isNativeProfileScope,
  isPiFarmslotHarnessProfileId,
  isPrivacyTier,
  type NativeProfileScope,
  type NativeSessionCreateParams,
  type NativeSessionInfo,
  normalizeHarnessProfileId,
  type PrivacyTier,
  type SafetyTier,
} from '@farmslot/protocol';

import {
  blindBoundaryIdentity,
  decodeNativeWorkerBlindBoundary,
  type NativeWorkerBlindBoundary,
} from './blind-launch.js';

const workerEnvironment = createRequire(import.meta.url)('../../scripts/native-worker-env.cjs') as {
  nativeWorkerProcessEnvironment(
    environment: NativeWorkerLaunch['environment'],
    base: NodeJS.ProcessEnv,
  ): NodeJS.ProcessEnv;
  projectToolsFirst(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv;
};

/** Private gateway/node/host contract. Public session RPCs never accept this environment. */
export interface NativeWorkerLaunch {
  leaseId: string;
  executable?: string;
  accountLabel?: string;
  environment: { set: Record<string, string>; unset: string[] };
  /** Runner-owned reviewer resume inputs. Tools still receive the full environment. */
  reviewerEnvironmentKeys?: string[];
  effort?: string;
  safetyTier: SafetyTier;
  /** Gateway-owned reviewer interaction policy. Does not change filesystem grants. */
  approvalPolicy?: 'never';
  /** Gateway-owned: an autonomous run removes the model's own question tool. */
  modelQuestions?: 'off';
  /** Optional built-in harness profile id (`pi-stock`, `pi-farmslot-v1`, `pi-farmslot-v1+subagent`). */
  harnessProfileId?: string;
  filesystemPolicy?: NativeWorkerFilesystemPolicy;
  /** A blind eval trial's capsule. An older host refuses the field, so it cannot run unbounded. */
  blind?: NativeWorkerBlindBoundary;
}

/** Source stays readable; tools may write only the separate task/output roots. */
export interface NativeWorkerFilesystemPolicy {
  readOnlyRoots: string[];
  writableRoots: string[];
}

export function validateNativeWorkerFilesystemPolicy(value: unknown): NativeWorkerFilesystemPolicy {
  const policy = object(value);
  if (Object.keys(policy).some((key) => !['readOnlyRoots', 'writableRoots'].includes(key)))
    throw new Error('Unsupported native worker filesystem policy field');
  for (const name of ['readOnlyRoots', 'writableRoots'] as const) {
    const roots = policy[name];
    if (
      !Array.isArray(roots) ||
      !roots.length ||
      roots.some((root) => typeof root !== 'string' || !isAbsolute(root) || root.includes('\0'))
    )
      throw new Error('Native worker filesystem roots must be nonempty absolute paths');
  }
  const result = policy as unknown as NativeWorkerFilesystemPolicy;
  const within = (root: string, file: string) => {
    const child = relative(root, file);
    return child === '' || (child !== '..' && !child.startsWith(`..${sep}`) && !isAbsolute(child));
  };
  if (
    result.readOnlyRoots.some((source) =>
      result.writableRoots.some((output) => within(source, output) || within(output, source)),
    )
  )
    throw new Error('Native worker source and writable roots must not overlap');
  return result;
}

export const NATIVE_WORKER_STATE = 'native.worker.state';
export const NATIVE_WORKER_ENSURE = 'native.worker.ensure';
export const NATIVE_WORKER_RESUME = 'native.worker.resume';
export const NATIVE_WORKER_SEND = 'native.worker.send';
export const NATIVE_WORKER_RESPOND = 'native.worker.respond';
export const NATIVE_WORKER_CLOSE = 'native.worker.close';
export const NATIVE_WORKER_CONFIRM_STOPPED = 'native.worker.confirmStopped';
export const NATIVE_WORKER_INTERRUPT = 'native.worker.interrupt';
export const NATIVE_WORKER_TRANSFER = 'native.worker.transfer';
export const NATIVE_WORKER_CANCEL = 'native.worker.cancel';
export const NATIVE_WORKER_READ = 'native.worker.read';
/** Removes a queued command. `native.worker.cancel` cancels a worker launch instead. */
export const NATIVE_WORKER_CANCEL_COMMAND = 'native.worker.cancelCommand';
/** Adds a message to the running turn when it can; otherwise sends it. An older host refuses it. */
export const NATIVE_WORKER_STEER = 'native.worker.steer';
export const NATIVE_WORKER_UPLOAD_ATTACHMENT = 'native.worker.uploadAttachment';
export const NATIVE_WORKER_COMPACT = 'native.worker.compact';
export const NATIVE_WORKER_METHODS: readonly string[] = [
  NATIVE_WORKER_READ,
  NATIVE_WORKER_STATE,
  NATIVE_WORKER_ENSURE,
  NATIVE_WORKER_RESUME,
  NATIVE_WORKER_SEND,
  NATIVE_WORKER_RESPOND,
  NATIVE_WORKER_CLOSE,
  NATIVE_WORKER_CONFIRM_STOPPED,
  NATIVE_WORKER_INTERRUPT,
  NATIVE_WORKER_TRANSFER,
  NATIVE_WORKER_CANCEL,
  NATIVE_WORKER_CANCEL_COMMAND,
  NATIVE_WORKER_STEER,
  NATIVE_WORKER_UPLOAD_ATTACHMENT,
  NATIVE_WORKER_COMPACT,
];

export interface NativeWorkerStateResult {
  stateDirectory: string;
  supportsContextCompaction?: boolean;
}

export interface NativeWorkerTarget {
  sessionId: string;
  executionNodeId?: string;
  generation: string;
  leaseId: string;
}
export interface NativeWorkerCancelTarget extends Omit<NativeWorkerTarget, 'generation'> {
  generation?: string;
  /** Cancelling a reserved successor may still find the source lease on the host. */
  sourceLeaseId?: string;
  /** Fence this durable recovery operation even if its launch has not reached the host. */
  resumeCommandId?: string;
}
export type NativeWorkerCancelResult = {
  sessionId: string;
  leaseId: string;
  generation?: string;
} & (
  | { cancelled: true; session?: NativeSessionInfo }
  | { cancelled: false; reason: 'generation-changed'; generation: string; session?: undefined }
);

export interface NativeWorkerResumeParams extends NativeSessionCreateParams {
  sessionId: string;
  resumeSessionId: string;
  generation: string;
  commandId: string;
  /** Explicit same-host parking relocation, fenced by the old generation and saved launch digest. */
  relocation?: { fromCwd: string };
  /**
   * Explicit switch to the named profile after the recorded account ran out of quota. `from` is
   * the exact saved launch, proved by its digest; the profile must keep `scope` and satisfy
   * `privacyTier`.
   */
  accountSwitch?: {
    from: NativeWorkerLaunch;
    scope: NativeProfileScope;
    privacyTier: PrivacyTier;
  };
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Invalid native worker launch object');
  return value as Record<string, unknown>;
}

const LAUNCH_FIELDS: readonly string[] = [
  'leaseId',
  'executable',
  'accountLabel',
  'environment',
  'effort',
  'safetyTier',
  'approvalPolicy',
  'modelQuestions',
  'harnessProfileId',
  'filesystemPolicy',
  'reviewerEnvironmentKeys',
  'blind',
];

function decodeBlindField(launch: Record<string, unknown>): Pick<NativeWorkerLaunch, 'blind'> {
  if (launch.blind === undefined) return {};
  if (launch.filesystemPolicy !== undefined)
    throw new Error('A blind trial worker cannot carry a review filesystem policy');
  return { blind: decodeNativeWorkerBlindBoundary(launch.blind) };
}

export function decodeNativeWorkerLaunch(value: unknown): NativeWorkerLaunch {
  const launch = object(value);
  const unsupported = Object.keys(launch).filter((key) => !LAUNCH_FIELDS.includes(key));
  if (unsupported.length)
    throw new Error(`Unsupported native worker launch field: ${unsupported.join(', ')}`);
  if (!['sandboxed', 'full-auto', 'dangerous'].includes(String(launch.safetyTier)))
    throw new Error('Invalid native worker safety tier');
  if (
    typeof launch.leaseId !== 'string' ||
    !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(launch.leaseId)
  )
    throw new Error('Native worker leaseId must be a lowercase UUID');
  for (const key of ['executable', 'accountLabel', 'effort'] as const)
    if (launch[key] !== undefined && (typeof launch[key] !== 'string' || !launch[key].trim()))
      throw new Error(`Invalid native worker ${key}`);
  if (typeof launch.effort === 'string' && !/^[a-z][a-z0-9_-]*$/.test(launch.effort))
    throw new Error('Invalid native worker effort');
  if (launch.approvalPolicy !== undefined && launch.approvalPolicy !== 'never')
    throw new Error('Invalid native worker approval policy');
  if (launch.modelQuestions !== undefined && launch.modelQuestions !== 'off')
    throw new Error('Invalid native worker model questions setting');
  if (
    launch.harnessProfileId !== undefined &&
    (typeof launch.harnessProfileId !== 'string' ||
      !/^[a-z0-9][a-z0-9_+.-]{0,63}$/i.test(launch.harnessProfileId.trim()))
  )
    throw new Error('Invalid native worker harness profile');
  const environment = object(launch.environment);
  if (Object.keys(environment).some((key) => !['set', 'unset'].includes(key)))
    throw new Error('Unsupported native worker environment field');
  const set = object(environment.set);
  const unset = environment.unset;
  const validName = (name: unknown): name is string =>
    typeof name === 'string' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(name);
  const reviewerEnvironmentKeys = launch.reviewerEnvironmentKeys;
  if (
    reviewerEnvironmentKeys !== undefined &&
    (!Array.isArray(reviewerEnvironmentKeys) ||
      !reviewerEnvironmentKeys.length ||
      !reviewerEnvironmentKeys.every(validName))
  )
    throw new Error('Invalid reviewer environment identity');
  if (
    !Array.isArray(unset) ||
    !unset.every(validName) ||
    !Object.keys(set).every(validName) ||
    !Object.values(set).every((item) => typeof item === 'string' && !item.includes('\0'))
  )
    throw new Error('Invalid native worker environment mutation');
  return {
    leaseId: launch.leaseId,
    ...(typeof launch.executable === 'string' ? { executable: launch.executable } : {}),
    ...(typeof launch.accountLabel === 'string' ? { accountLabel: launch.accountLabel } : {}),
    ...(typeof launch.effort === 'string' ? { effort: launch.effort } : {}),
    ...(reviewerEnvironmentKeys === undefined ? {} : { reviewerEnvironmentKeys }),
    safetyTier: launch.safetyTier as SafetyTier,
    ...(launch.approvalPolicy === 'never' ? { approvalPolicy: 'never' } : {}),
    ...(launch.modelQuestions === 'off' ? { modelQuestions: 'off' } : {}),
    ...(typeof launch.harnessProfileId === 'string'
      ? { harnessProfileId: launch.harnessProfileId.trim() }
      : {}),
    ...(launch.filesystemPolicy === undefined
      ? {}
      : {
          filesystemPolicy: validateNativeWorkerFilesystemPolicy(launch.filesystemPolicy),
        }),
    environment: { set: set as Record<string, string>, unset },
    ...decodeBlindField(launch),
  };
}

/** The optional parts of a worker resume that change its workspace or account. */
export function decodeNativeWorkerResumeChanges(
  value: Record<string, unknown>,
): Pick<NativeWorkerResumeParams, 'relocation' | 'accountSwitch'> {
  const changes: Pick<NativeWorkerResumeParams, 'relocation' | 'accountSwitch'> = {};
  if (value.relocation !== undefined) {
    const { fromCwd } = object(value.relocation);
    if (typeof fromCwd !== 'string' || !fromCwd) throw new Error('fromCwd is required');
    changes.relocation = { fromCwd };
  }
  if (value.accountSwitch !== undefined) {
    const { from, scope, privacyTier } = object(value.accountSwitch);
    if (!isNativeProfileScope(scope) || !isPrivacyTier(privacyTier))
      throw new Error('Worker account switch requires a known scope and privacy tier');
    changes.accountSwitch = { from: decodeNativeWorkerLaunch(from), scope, privacyTier };
  }
  return changes;
}

/**
 * Values the gateway rederives, not launch settings. It sets GW_URL from the URL the node dials,
 * which may change across a node redeploy or reconnect, and a blind trial reviewer's guard, which
 * reviewers retained from before it existed must still resume with.
 */
const REDERIVED_ENVIRONMENT = new Set(['GW_URL', 'FARMSLOT_BLIND_CLAUDE_GUARD']);

/**
 * Journals bind sandbox grants and worker settings without retaining environment values.
 * The gateway rederives reviewer approval routing and the run's model-questions setting on
 * resume, like gateway routing; they may suppress prompts without changing the bound tier or
 * filesystem grants.
 */
export function nativeWorkerLaunchDigest(launch: NativeWorkerLaunch): string {
  const keys = launch.reviewerEnvironmentKeys && new Set(launch.reviewerEnvironmentKeys);
  const digest = createHash('sha256')
    .update(
      JSON.stringify({
        ...(keys ? { reviewerEnvironmentKeys: [...keys].sort() } : {}),
        executable: launch.executable,
        accountLabel: launch.accountLabel,
        safetyTier: launch.safetyTier,
        effort: launch.effort,
        ...(isPiFarmslotHarnessProfileId(launch.harnessProfileId)
          ? { harnessProfileId: normalizeHarnessProfileId(launch.harnessProfileId) }
          : {}),
        ...(launch.filesystemPolicy ? { filesystemPolicy: launch.filesystemPolicy } : {}),
        ...(launch.blind ? { blind: blindBoundaryIdentity(launch.blind) } : {}),
        environment: {
          set: Object.entries(launch.environment.set)
            .filter(([name]) => !REDERIVED_ENVIRONMENT.has(name) && (!keys || keys.has(name)))
            .sort(([a], [b]) => a.localeCompare(b)),
          unset: [...new Set(launch.environment.unset)]
            .filter((name) => !keys || keys.has(name))
            .sort(),
        },
      }),
    )
    .digest('hex');
  return keys ? `reviewer-v1:${digest}` : digest;
}

/**
 * The launch without one recipe provider, `<X>_PACKAGE_ROOT` and the `<X>_BIN` beside it, for each
 * it sets. A project declares a single provider, so any other package root was already there.
 */
function launchesWithoutOneProvider(launch: NativeWorkerLaunch): NativeWorkerLaunch[] {
  const { set, unset } = launch.environment;
  return Object.keys(set)
    .filter((name) => name.endsWith('_PACKAGE_ROOT'))
    .map((root) => {
      const provider = [root, root.replace(/_PACKAGE_ROOT$/, '_BIN')];
      const kept = Object.entries(set).filter(([name]) => !provider.includes(name));
      return { ...launch, environment: { set: Object.fromEntries(kept), unset } };
    });
}

/**
 * A legacy journal upgrades only after its original, complete launch still verifies. Static
 * reviewers from that time got no recipe provider, so theirs may also verify without one.
 */
export function nativeWorkerLaunchMatchesDigest(
  expected: string,
  launch: NativeWorkerLaunch,
): boolean {
  return (
    expected === nativeWorkerLaunchDigest(launch) ||
    (launch.reviewerEnvironmentKeys !== undefined &&
      !expected.startsWith('reviewer-v1:') &&
      [launch, ...launchesWithoutOneProvider(launch)].some(
        (original) =>
          expected ===
          nativeWorkerLaunchDigest({ ...original, reviewerEnvironmentKeys: undefined }),
      ))
  );
}

export function nativeWorkerEnvironment(launch: NativeWorkerLaunch): NodeJS.ProcessEnv {
  return workerEnvironment.nativeWorkerProcessEnvironment(launch.environment, process.env);
}

/** A worker's final runner environment keeps project-pinned tools ahead of the runner's own directory. */
export const nativeWorkerProjectToolsFirst = workerEnvironment.projectToolsFirst;
