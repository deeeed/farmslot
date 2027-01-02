import { readFileSync } from 'node:fs';
import path from 'node:path';
import { deflateSync } from 'node:zlib';

import {
  type EvalBlindTrial,
  type EvalProofSource,
  primaryRoleForFlow,
  type Run,
  selectsNoRecipes,
} from '@farmslot/protocol';
import type { FarmPaths, legacyRemoteFarmPaths } from '@farmslot/protocol/node/farm-paths';

import { runnerLaunchDir } from '../../../../scripts/lib/runner-runtime.cjs';
import { shSingleQuote } from '../../../../scripts/lib/shell-quote.mjs';
import type { SlotVars } from '../core/config.js';
import { withFarmGitConfig } from '../core/farm-git.js';
import { PINNED_HARNESS_PATH } from '../core/project-env.js';
import { workerTaskDirectory } from '../run-engine/worker-task-dir.js';
import { boundProviderRoot } from '../tasks/pinned-libraries.js';

import { usesEvalTrialCapsule } from './trial-policy.js';

export interface BlindGitSpec {
  slotId: string;
  slotEpoch: number;
  repo: string;
  capsule: string;
  /** The node's farm home, data, archive and run roots, where a trial's Pi home may not be. */
  hostDeniedRoots?: string[];
  /** The capture-helper the node service runs; `boundary` links it as `bin/capture-helper`. */
  captureHelper?: string;
  /** The checkout's task root on the node; `boundary` links it as `tasks`. */
  taskRoot?: string;
  /** Configured ports the trial browser is never given. */
  slotResourcePorts?: Record<string, number>;
  runId: string;
  branch: string;
  baseSha: string;
  referenceCommits: string[];
  /** Ignored paths eval preparation keeps in place, relative to the checkout. */
  keepIgnored?: string[];
  /** Paths `isolate` parks even when they hold a kept one, because dispatch deletes them. */
  parkWhole?: string[];
  /** Normal-slot parking is limited to declared task/runtime/artifact roots. */
  cleanupRoots?: string[];
  /** Protocol-owned directory name, resolved beside the real checkout on the node. */
  priorWorkDirectory?: string;
  proof?: EvalProofSource;
  /** `restore`: no worker got this trial's prompt, so its branch goes if it still is the base. */
  dropTrialBranch?: boolean;
  /** `boundary` also runs the minute-zero leak probe (implementation trials, first preparation). */
  probe?: boolean;
  /** A no-recipe baseline: `boundary` replaces the recipe commands with ones that refuse. */
  noRecipes?: true;
  /** Captured from the admitted project/task, never from worker arguments. */
  proofBoundary?: {
    taskRoot: string;
    currentTask: string;
    runtimeRoots: string[];
    deniedRoots: string[];
  };
}

/** The trial's identity on its slot, as every blind Git action takes it. */
export function gitSpec(
  run: Run,
  vars: SlotVars,
  blind: EvalBlindTrial,
  epoch: number,
  capsule: string,
  slotId = run.slotId,
): BlindGitSpec {
  if (!run.branch || slotId !== vars.slotId)
    throw new Error('Blind trial branch/slot identity is missing.');
  return {
    slotId: vars.slotId,
    slotEpoch: epoch,
    repo: vars.remoteRepo,
    capsule,
    runId: run.id,
    branch: run.branch,
    baseSha: blind.baseSha,
    referenceCommits: blind.referenceCommits,
    ...(blind.proof ? { proof: blind.proof.source } : {}),
    ...(selectsNoRecipes(run.engineState?.evalExperiment) ? { noRecipes: true } : {}),
  };
}

/** Farm stores a trial's own Pi home must stay outside of. */
export function blindHostRoots(
  paths: FarmPaths | ReturnType<typeof legacyRemoteFarmPaths>,
): Pick<BlindGitSpec, 'hostDeniedRoots'> {
  const data = 'data' in paths ? paths.data : undefined;
  return {
    hostDeniedRoots: [
      paths.home,
      paths.state.runs,
      ...('backups' in paths ? [paths.backups] : []),
      ...(data ? [data.root, data.runBundles, data.runArchive, data.taskPinsArchive] : []),
    ],
  };
}

// Compressed: the whole command is one argument of `bash -c`, and Linux limits one to 128 KiB.
const packed = deflateSync(readFileSync(new URL('./blind-git.py', import.meta.url))).toString(
  'base64',
);
const script = `import base64, zlib
exec(compile(zlib.decompress(base64.b64decode('${packed}')), 'blind-git.py', 'exec'))`;

export type BlindGitAction =
  | 'plan'
  | 'isolate'
  | 'boundary'
  | 'verify'
  | 'probe'
  | 'restore'
  | 'park-ignored'
  | 'park-reinstalled';

export function buildBlindGitCommand(action: BlindGitAction, spec: BlindGitSpec): string {
  // As tmux-launch-script.ts writes it.
  const launchDirs = [runnerLaunchDir(spec.repo)];
  return withFarmGitConfig(
    `python3 - ${shSingleQuote(JSON.stringify({ ...spec, launchDirs, action }))} <<'FARMSLOT_BLIND_GIT_PY'\n${script}\nFARMSLOT_BLIND_GIT_PY`,
  );
}

/**
 * Runs a node-side command holding the capsule's trial browser lock, which
 * restore takes too (blind-git.py `start_trial_browser`). It runs only while
 * the capsule's temp allocation is intact, with the lock on fd 9.
 */
export function withTrialBrowserLock(command: string, capsule: string): string {
  const request = JSON.stringify({ action: 'trial-browser-start', capsule, command });
  return `python3 - ${shSingleQuote(request)} <<'FARMSLOT_BLIND_GIT_PY'\n${script}\nFARMSLOT_BLIND_GIT_PY`;
}

export type BlindTrialWorkerBoundary = Pick<BlindGitSpec, 'capsule' | 'baseSha'> & {
  browserCdpPort?: number;
  /** The provider root the task is bound to, under the project's configured variable name. */
  providerRoot?: { name: string; root: string };
  /** The trial's recipe library selection; absent, neither of its variables reaches the worker. */
  recipeLibraries?: string;
  /** A no-recipe baseline: no recipe library, and no path to the pinned harness. */
  noRecipes?: true;
  /** A code review trial: its worker's runner loads no skill, the operator's or the project's. */
  noSkills?: true;
  /** The worker's task directory below the checkout's task root: `<flow>/<folder>`. */
  task?: string;
};

export const BLIND_EGRESS_DENY_PROXY = 'http://127.0.0.1:9';
export const DEFAULT_BLIND_EGRESS_NO_PROXY = 'localhost,127.0.0.1,::1,.localhost';
const LOWERCASE_PROXY_ENVIRONMENT = ['http_proxy', 'https_proxy', 'all_proxy', 'no_proxy'] as const;
/** Exact names only. Reasons and provider exceptions: ./blind-environment.md. */
const BLIND_ENVIRONMENT = [
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'TMPDIR',
  'TMP',
  'TEMP',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'LC_MESSAGES',
  'TZ',
  'TERM',
  'COLORTERM',
  'NO_COLOR',
  'TMUX_PANE',
  'DISABLE_OMC',
  'DISABLE_OMX',
  'FARMSLOT_HOME',
  'FARMSLOT_CONFIG_DIR',
  'FARMSLOT_ROOT',
  'FARMSLOT_CLI',
  'FARMSLOT_TASK_DIR',
  'FARMSLOT_SLOT_ID',
  'FARMSLOT_MACHINE',
  'FARMSLOT_RUN_ID',
  'FARMSLOT_WORKER_RUN_ID',
  'FARMSLOT_NODE22_BIN',
  'CORE_NODE_BIN',
  // Task-bound tools resolve the retained project pack when no live registry is inherited.
  'FARMSLOT_POOL_DIR',
  'FARMSLOT_RUNS_DIR',
  'FARMSLOT_NATIVE_STATE_DIR',
  'FARMSLOT_LOG_DIR',
  'FARMSLOT_SOURCE_RECEIPT',
  'FARMSLOT_SOURCE_LOCK_DIGEST',
  'FARMSLOT_SOURCE_PACK_ID',
  'FARMSLOT_SOURCE_PACK_ENTRY',
  'FARMSLOT_RECIPE_SOURCE_TRUST',
  'FARMSLOT_RECIPE_SOURCE_KIND',
  'FARMSLOT_RECIPE_SOURCE_NAME',
  'PI_CODING_AGENT_DIR',
  'CODEX_HOME',
  'CLAUDE_CONFIG_DIR',
  'CLAUDE_SECURESTORAGE_CONFIG_DIR',
  'CURSOR_CONFIG_DIR',
  'CURSOR_DATA_DIR',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_CACHE_HOME',
  'GROK_HOME',
  'OPENCODE_CONFIG',
  'OPENCODE_CONFIG_DIR',
  'GROK_ASK_USER_QUESTION',
  'OPENCODE_PERMISSION',
  'RECIPE_LIBRARY_PATH',
  'RECIPE_RUNTIME_DIR',
  'RECIPE_PROJECT_ROOT',
  'RECIPE_TASK_DIR',
  'RECIPE_SLOT_ID',
  'RECIPE_WALLET_FIXTURE',
  'RECIPE_WEB_DAPP_POLICY',
  'RECIPE_HARNESS_CHROME_BIN',
  'RECIPE_HARNESS_BROWSER',
  'MM_HARNESS_BIN',
  'TERMINAL_CHROME_BIN',
  'WATCHER_PORT',
  'METRO_PORT',
  'RECIPE_WATCHER_PORT',
  'TERMINAL_APP_PORT',
  'SIMULATOR_UDID',
  'IOS_SIMULATOR',
  'SIM_UDID',
  'ANDROID_DEVICE',
  'DEVICE_UDID',
  'ADB_SERIAL',
  'ANDROID_SERIAL',
  'ANDROID_HOME',
  'ANDROID_SDK_ROOT',
  'JAVA_HOME',
  'DEVELOPER_DIR',
  'SDKROOT',
  'ASDF_DATA_DIR',
  'ASDF_NODEJS_LEGACY_FILE_DYNAMIC_STRATEGY',
  'NVM_DIR',
  'VOLTA_HOME',
  'COREPACK_HOME',
  'CI',
  'NODE_ENV',
  'PYTHONDONTWRITEBYTECODE',
  // Set by this wrapper, never admitted with ambient values.
  'GH_CONFIG_DIR',
  'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC',
  'CLAUDE_CODE_TMPDIR',
  'TMPPREFIX',
  'ZDOTDIR',
  'GIT_TERMINAL_PROMPT',
  'FARMSLOT_CI_BASE_REF',
  'FARMSLOT_BLIND_TRIAL',
  'FARMSLOT_BLIND_CDP_PORT',
  'FARMSLOT_BLIND_BROKER_DIR',
  'MAC_CHROMIUM_TMPDIR',
  'CDP_PORT',
  'RECIPE_CDP_PORT',
  'GIT_TRACE2_EVENT',
  'GIT_TRACE2_EVENT_NESTING',
  'GIT_SSH_COMMAND',
  'GIT_CONFIG_COUNT',
  'GIT_CONFIG_KEY_0',
  'GIT_CONFIG_VALUE_0',
  'GIT_CONFIG_KEY_1',
  'GIT_CONFIG_VALUE_1',
  'GIT_CONFIG_KEY_2',
  'GIT_CONFIG_VALUE_2',
  'RECIPE_RN_IDB_PATH',
  // Set by this wrapper from the trial's link to the node's helper (blind-environment.md).
  'CAPTURE_HELPER_PATH',
  // Set by this wrapper: the host's shared capture-helper broker, and where it may write for a trial.
  'CAPTURE_HELPER_SOCKET',
  'CAPTURE_HELPER_OUTPUT_ROOTS',
  // Set by this wrapper: outbound HTTP/HTTPS egress deny proxy + capsule allowlist.
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'NO_PROXY',
];

/** Admitted names a no-recipe baseline's worker never receives. */
const RECIPE_ENVIRONMENT = ['RECIPE_LIBRARY_PATH', 'MM_HARNESS_BIN'];

export const withoutRecipeNames = (
  names: readonly string[],
  { noRecipes }: Pick<BlindTrialWorkerBoundary, 'noRecipes'>,
): string[] => names.filter((name) => !noRecipes || !RECIPE_ENVIRONMENT.includes(name));

/** Every name a blind worker may receive: the fixed list plus its runner's model entries. */
export function blindEnvironmentNames(modelEnvironment: readonly string[] = []): string[] {
  const names = [...BLIND_ENVIRONMENT, ...modelEnvironment];
  if (names.some((name) => !/^[A-Z_][A-Z0-9_]*$/.test(name)))
    throw new Error('Invalid blind model environment name');
  return names;
}

/** Values only the trial binds. Their names are admitted with them, so a host value never enters. */
export function blindBoundEnvironment(trial: BlindTrialWorkerBoundary): Record<string, string> {
  const { providerRoot, recipeLibraries, noSkills } = trial;
  return {
    ...(providerRoot ? { [providerRoot.name]: providerRoot.root } : {}),
    ...(recipeLibraries
      ? { MM_HARNESS_LIBRARIES: recipeLibraries, RECIPE_LIBRARY_SELECTION: recipeLibraries }
      : {}),
    ...(noSkills ? { FARMSLOT_BLIND_NO_SKILLS: '1' } : {}),
  };
}

/**
 * Boundary values known before launch, for terminal and native workers alike. The node adds the
 * ones it must read there: PATH, the private temp directory and the trial's runner homes.
 */
export function blindStaticEnvironment(trial: BlindTrialWorkerBoundary): Record<string, string> {
  const boundary = `${trial.capsule}/boundary`;
  const deny = shSingleQuote(`${boundary}/bin/deny`);
  const { browserCdpPort } = trial;
  const port = browserCdpPort ? String(browserCdpPort) : undefined;
  return {
    ...blindBoundEnvironment(trial),
    FARMSLOT_CI_BASE_REF: trial.baseSha,
    GH_CONFIG_DIR: `${boundary}/gh-config`,
    // The Claude footer PR badge (2.1.352+) runs `gh auth token` in the background; only this
    // switch reaches it from the environment. The gh stand-in keeps recording any real call.
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    // zsh always reads $ZDOTDIR/.zshenv; home startup files export operator secrets.
    ZDOTDIR: `${boundary}/shell`,
    GIT_TERMINAL_PROMPT: '0',
    // Every capsule worker: recipes keep the trial CDP port and Pi releases provider keys.
    FARMSLOT_BLIND_TRIAL: '1',
    ...(port ? { FARMSLOT_BLIND_CDP_PORT: port, RECIPE_CDP_PORT: port, CDP_PORT: port } : {}),
    // Records transports the isolated repository refuses, for any git binary.
    GIT_TRACE2_EVENT: `${boundary}/git-trace.jsonl`,
    GIT_TRACE2_EVENT_NESTING: '1',
    GIT_SSH_COMMAND: `${deny} ssh`,
    // An empty helper clears inherited helpers such as a keychain.
    GIT_CONFIG_COUNT: '3',
    GIT_CONFIG_KEY_0: 'credential.helper',
    GIT_CONFIG_VALUE_0: '',
    GIT_CONFIG_KEY_1: 'credential.helper',
    GIT_CONFIG_VALUE_1: `!${deny} credential`,
    // The operator's commit.gpgsign would reach a signing key or agent the trial cannot use.
    GIT_CONFIG_KEY_2: 'commit.gpgsign',
    GIT_CONFIG_VALUE_2: 'false',
    // idb keeps its companion sockets, state and logs in shared /tmp/idb; this wrapper moves
    // them into the trial directory. Absent when the node has no idb, like an unset path.
    RECIPE_RN_IDB_PATH: `${boundary}/bin/idb`,
    // Empty selects the helper's default socket: only one broker may own ScreenCaptureKit on a
    // host. The broker writes for this trial only below these two capsule links.
    CAPTURE_HELPER_SOCKET: '',
    CAPTURE_HELPER_OUTPUT_ROOTS: JSON.stringify([
      `${boundary}/tmp`,
      ...(trial.task ? [`${boundary}/tasks/${trial.task}`] : []),
    ]),
    // Non-allowlisted outbound HTTP/HTTPS requests fail immediately against a closed loopback
    // proxy; localhost and runner model API endpoints are exempted via NO_PROXY from
    // boundary/egress-allowlist.
    HTTP_PROXY: BLIND_EGRESS_DENY_PROXY,
    HTTPS_PROXY: BLIND_EGRESS_DENY_PROXY,
    ALL_PROXY: BLIND_EGRESS_DENY_PROXY,
  };
}

/**
 * Start a blind worker without GitHub credentials. Never under macOS Seatbelt (ADR-030
 * Amendment 11; no-seatbelt-eval-capsule.test.ts).
 * Its gh, credential-helper and SSH-transport calls reach the capsule's
 * recording stand-ins, and Git's trace records refused transports.
 */
export function withBlindTrialBoundary(
  command: string,
  trial: BlindTrialWorkerBoundary,
  modelEnvironment: readonly string[] = [],
): string {
  const boundary = `${trial.capsule}/boundary`;
  const names = withoutRecipeNames(
    blindEnvironmentNames([
      ...modelEnvironment,
      ...Object.keys(blindBoundEnvironment(trial)),
      'FARMSLOT_BLIND_PI_GUARD',
    ]),
    trial,
  );
  // Quoted conditional expansion preserves empty values, spaces and newlines,
  // and omits unset variables. No parent environment enumeration or logging.
  const environment = [...names, ...LOWERCASE_PROXY_ENVIRONMENT, 'NODE_OPTIONS']
    .map((name) => `\${${name}+"${name}=$${name}"}`)
    .join(' ');
  return [
    // Without a trial port the worker keeps the slot's CDP port, as an ordinary launch does.
    `unset ${trial.browserCdpPort ? 'CDP_PORT RECIPE_CDP_PORT ' : ''}FARMSLOT_BLIND_CDP_PORT FARMSLOT_BLIND_TRIAL FARMSLOT_BLIND_NO_SKILLS NODE_OPTIONS HTTP_PROXY HTTPS_PROXY ALL_PROXY NO_PROXY http_proxy https_proxy all_proxy no_proxy`,
    ...Object.entries(blindStaticEnvironment(trial)).map(
      ([name, value]) =>
        // Only single-digit flags and counts stay bare.
        `export ${name}=${/^[0-9]$/.test(value) ? value : shSingleQuote(value)}`,
    ),
    `NO_PROXY="$(/bin/cat ${shSingleQuote(`${boundary}/egress-allowlist`)} 2>/dev/null || true)"`,
    `[ -n "$NO_PROXY" ] || NO_PROXY=${shSingleQuote(DEFAULT_BLIND_EGRESS_NO_PROXY)}`,
    'export NO_PROXY http_proxy="$HTTP_PROXY" https_proxy="$HTTPS_PROXY" all_proxy="$ALL_PROXY" no_proxy="$NO_PROXY"',
    // Node 22+ built-in fetch/http/https ignore proxy env vars by default; load the capsule
    // socket egress guard whenever prepare_boundary() wrote it.
    `{ [ -f ${shSingleQuote(`${boundary}/node-egress-guard.cjs`)} ] && export NODE_OPTIONS=${shSingleQuote(`--require ${JSON.stringify(`${boundary}/node-egress-guard.cjs`)}`)}; true; }`,
    // Pi loads this by path: a harness profile's --no-extensions skips the trial home's own. A
    // capsule prepared before it existed has no file, and Pi refuses a missing path.
    `export FARMSLOT_BLIND_PI_GUARD=${shSingleQuote(`${boundary}/pi-agent/extensions/farmslot-blind-tmp-guard.js`)}`,
    '{ [ -f "$FARMSLOT_BLIND_PI_GUARD" ] || unset FARMSLOT_BLIND_PI_GUARD; }',
    ...(trial.noRecipes ? [`unset ${RECIPE_ENVIRONMENT.join(' ')}`] : [PINNED_HARNESS_PATH]),
    `export PATH=${shSingleQuote(`${boundary}/bin`)}:"$PATH"`,
    `TMPDIR="$(/usr/bin/readlink ${shSingleQuote(`${boundary}/tmp`)})"`,
    'export TMPDIR TMP="$TMPDIR" TEMP="$TMPDIR" FARMSLOT_BLIND_BROKER_DIR="$TMPDIR/broker" MAC_CHROMIUM_TMPDIR="$TMPDIR"',
    // The helper the node service runs, linked at preparation; a pane's own value only without
    // one. Either only while it is an executable file: a retained capsule can outlive its helper.
    '{ { [ -f "${CAPTURE_HELPER_PATH:-}" ] && [ -x "$CAPTURE_HELPER_PATH" ]; } || unset CAPTURE_HELPER_PATH; }',
    `{ h="$(/usr/bin/readlink ${shSingleQuote(`${boundary}/bin/capture-helper`)} 2>/dev/null)" && [ -f "$h" ] && [ -x "$h" ] && export CAPTURE_HELPER_PATH="$h"; unset h; }`,
    // Claude ignores TMPDIR and makes /tmp/claude-<uid> for every command. zsh ignores it too:
    // heredocs go to $TMPPREFIX*, by default /tmp/zsh*.
    'export CLAUDE_CODE_TMPDIR="$TMPDIR" TMPPREFIX="$TMPDIR/zsh"',
    // A Pi home the pane carries, and no project or pool setting named, is the operator's.
    `{ [ "\${PI_CODING_AGENT_DIR:-}" = "$(/bin/cat ${shSingleQuote(`${boundary}/pi-configured`)} 2>/dev/null)" ] || unset PI_CODING_AGENT_DIR; }`,
    // An unconfigured Pi uses the trial's own home, which holds no operator login.
    `{ [ -n "\${PI_CODING_AGENT_DIR:-}" ] || ! [ -L ${shSingleQuote(`${boundary}/pi-agent`)} ] || export PI_CODING_AGENT_DIR="$(/usr/bin/readlink ${shSingleQuote(`${boundary}/pi-agent`)})"; }`,
    `/usr/bin/env -i ${environment} /bin/sh -c ${shSingleQuote(command)}`,
  ].join(' && ');
}

/** The capsule a relaunched worker of a blind trial must start under; reviewers keep their own launch. */
export function blindTrialWorkerBoundary(
  run: (Pick<Run, 'engineState' | 'flowType'> & Partial<Pick<Run, 'taskFile'>>) | null | undefined,
  role?: string | null,
): BlindTrialWorkerBoundary | undefined {
  // A review-fix context is the trial's own worker, in the session it already has.
  if (!run || (role && role !== 'review-fix' && role !== primaryRoleForFlow(run.flowType)))
    return undefined;
  const trial = run.engineState?.evalExperiment?.blind;
  const capsule = trial?.isolation?.capsulePath;
  const name = trial?.isolation?.providerRootEnv;
  const recipeLibraries = run.engineState?.evalExperiment?.recipeLibraries?.harnessLibraries;
  const root = name && run.taskFile ? boundProviderRoot(path.dirname(run.taskFile)) : undefined;
  return usesEvalTrialCapsule(trial) && trial && capsule
    ? {
        capsule,
        baseSha: trial.baseSha,
        browserCdpPort: trial.isolation?.browserCdpPort,
        ...(name && root ? { providerRoot: { name, root } } : {}),
        ...(recipeLibraries ? { recipeLibraries } : {}),
        ...(selectsNoRecipes(run.engineState?.evalExperiment) ? { noRecipes: true } : {}),
        ...(trial.isolation?.noSkills ? { noSkills: true } : {}),
        ...(run.taskFile ? { task: workerTaskDirectory(run.taskFile, '', '') } : {}),
      }
    : undefined;
}

/**
 * The host /tmp guard for a capsule trial's reviewer, which runs outside the capsule and so gets
 * none of its environment. Empty for the trial's own worker, whose node sets the guard.
 */
export function blindReviewerEnvironment(
  run: Pick<Run, 'engineState'>,
  role: string,
): Record<string, string> {
  const trial = run.engineState?.evalExperiment?.blind;
  const capsule = trial?.isolation?.capsulePath;
  if (role !== 'review' || !usesEvalTrialCapsule(trial) || !capsule) return {};
  return { FARMSLOT_BLIND_CLAUDE_GUARD: `${capsule}/boundary/claude-tmp-guard.mjs` };
}

/** What a blind trial adds to a native launch in one role: the worker's capsule or the reviewer's guard. */
export const blindNativeRole = (
  run: Parameters<typeof blindTrialWorkerBoundary>[0] & Pick<Run, 'engineState'>,
  role: string,
) => ({
  blind: blindTrialWorkerBoundary(run, role),
  blindReviewer: blindReviewerEnvironment(run, role),
});
