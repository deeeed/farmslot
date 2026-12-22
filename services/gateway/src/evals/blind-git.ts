import { readFileSync } from 'node:fs';
import path from 'node:path';
import { deflateSync } from 'node:zlib';

import {
  type EvalBlindTrial,
  type EvalProofSource,
  primaryRoleForFlow,
  type Run,
} from '@farmslot/protocol';
import type { FarmPaths, legacyRemoteFarmPaths } from '@farmslot/protocol/node/farm-paths';

import { runnerLaunchDir } from '../../../../scripts/lib/runner-runtime.cjs';
import { shSingleQuote } from '../../../../scripts/lib/shell-quote.mjs';
import type { SlotVars } from '../core/config.js';
import { withFarmGitConfig } from '../core/farm-git.js';
import { boundProviderRoot } from '../tasks/pinned-libraries.js';

import { usesBlindSeatbelt, usesEvalTrialCapsule } from './trial-policy.js';

export interface BlindGitSpec {
  slotId: string;
  slotEpoch: number;
  repo: string;
  capsule: string;
  /** Other slot checkouts on the node, which the worker sandbox cannot read. */
  siblingRepos?: string[];
  /** The node's resolved pool, runs and projects roots, which the worker sandbox cannot write. */
  farmConfigRoots?: string[];
  /** The node's farm home, data, archive and run roots, which the worker sandbox cannot read. */
  hostDeniedRoots?: string[];
  /** Task pins and installed code inside those roots that the worker still reads. */
  hostReadableRoots?: string[];
  /** The capture-helper the node service runs; `boundary` links it as `bin/capture-helper`. */
  captureHelper?: string;
  /** Configured ports for collision diagnostics; slot CDP is always denied. */
  slotResourcePorts?: Record<string, number>;
  runId: string;
  branch: string;
  baseSha: string;
  referenceCommits: string[];
  /** Ignored paths eval preparation keeps in place, relative to the checkout. */
  keepIgnored?: string[];
  /** Normal-slot parking is limited to declared task/runtime/artifact roots. */
  cleanupRoots?: string[];
  /** Protocol-owned directory name, resolved beside the real checkout on the node. */
  priorWorkDirectory?: string;
  proof?: EvalProofSource;
  /** `claude-ready`: the admitted names, one of which must carry the worker's login. */
  authEnvironment?: readonly string[];
  /** `claude-ready`: a native host checks the login itself, in the environment its worker gets. */
  loginAtLaunch?: boolean;
  /** `restore`: no worker got this trial's prompt, so its branch goes if it still is the base. */
  dropTrialBranch?: boolean;
  /** `boundary` also runs the minute-zero leak probe (implementation trials, first preparation). */
  probe?: boolean;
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
  };
}

/** Farm stores the worker cannot read, and the pinned or installed code inside them it runs. */
export function blindHostRoots(
  paths: FarmPaths | ReturnType<typeof legacyRemoteFarmPaths>,
): Pick<BlindGitSpec, 'hostDeniedRoots' | 'hostReadableRoots'> {
  const data = 'data' in paths ? paths.data : undefined;
  return {
    hostDeniedRoots: [
      paths.home,
      paths.state.runs,
      ...('backups' in paths ? [paths.backups] : []),
      ...(data ? [data.root, data.runBundles, data.runArchive, data.taskPinsArchive] : []),
    ],
    hostReadableRoots: [
      'taskPins' in paths.state ? paths.state.taskPins : path.posix.join(paths.home, 'task-pins'),
      paths.code.cli,
      paths.code.bin,
      paths.code.support,
      paths.code.agentRuntimeScripts,
    ],
  };
}

// Compressed: the whole command is one argument of `bash -c`, and Linux limits one to 128 KiB.
const packed = deflateSync(readFileSync(new URL('./blind-git.py', import.meta.url))).toString(
  'base64',
);
const script = `import base64, zlib
exec(compile(zlib.decompress(base64.b64decode('${packed}')), 'blind-git.py', 'exec'))`;

export function buildBlindGitCommand(
  action:
    | 'plan'
    | 'isolate'
    | 'boundary'
    | 'verify'
    | 'probe'
    | 'claude-ready'
    | 'restore'
    | 'park-ignored',
  spec: BlindGitSpec,
): string {
  // Each slot's launch directory, own slot first, as tmux-launch-script.ts writes it.
  const launchDirs = [spec.repo, ...(spec.siblingRepos ?? [])].map(runnerLaunchDir);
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
  /** False for proof trials, which launch without macOS Seatbelt; absent means Seatbelt. */
  seatbelt?: boolean;
};

/** The trial capture-helper broker socket, inside `FARMSLOT_BLIND_BROKER_DIR`. */
export const CAPTURE_HELPER_SOCKET_NAME = 'capture-helper.sock';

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
  'FARMSLOT_BLIND_SEATBELT',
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
  // Set by this wrapper: the trial's own capture-helper broker, in the trial broker directory.
  'CAPTURE_HELPER_SOCKET',
];

/** Every name a blind worker may receive: the fixed list plus its runner's model entries. */
export function blindEnvironmentNames(modelEnvironment: readonly string[] = []): string[] {
  const names = [...BLIND_ENVIRONMENT, ...modelEnvironment];
  if (names.some((name) => !/^[A-Z_][A-Z0-9_]*$/.test(name)))
    throw new Error('Invalid blind model environment name');
  return names;
}

/** The blind launch shells' own environment. No credential, no startup file. */
const BLIND_LAUNCH_SHELL_ENVIRONMENT = [
  'HOME',
  'USER',
  'LOGNAME',
  'PATH',
  'SHELL',
  'TMPDIR',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'LC_MESSAGES',
  'TZ',
  'TERM',
  'COLORTERM',
  'NO_COLOR',
  'TMUX',
  'TMUX_PANE',
];

/**
 * tmux pane command for a blind launch script. The pane's own shell exits into
 * `env -i` and a startup-file-free bash holding only the names above; the
 * worker's admitted names reach the script's subshell on fd 3, never through a
 * long-lived ancestor's environment or argv. See ./blind-environment.md.
 */
export function blindLaunchShellCommand(script: string, names: readonly string[]): string {
  const keep = BLIND_LAUNCH_SHELL_ENVIRONMENT.map((name) => `\${${name}+"${name}=$${name}"}`);
  // Separate `exec`s: a redirect on the final exec would leak the substitution's fd.
  const stage = [
    'script=$1; shift',
    `exec 3< <(for name in "$@"; do [ -z "\${!name+x}" ] || printf '%s=%s\\0' "$name" "\${!name}"; done)`,
    `exec /usr/bin/env -i ${keep.join(' ')} "$BASH" --noprofile --norc "$script"`,
  ].join('\n');
  return `exec bash --noprofile --norc -c ${shSingleQuote(stage)} farmslot-blind-launch ${script} ${names.join(' ')}`;
}

/**
 * Blind launch script body. The admitted values are read into an unexported
 * array; only the worker subshell exports them before its own `env -i`.
 */
export function blindLaunchScript(command: string, after: readonly string[] = []): string {
  return [
    '__farmslot_env=()',
    `while IFS= read -r -d '' __farmslot_kv; do __farmslot_env+=("$__farmslot_kv"); done <&3`,
    'exec 3<&-',
    '(',
    '[ ${#__farmslot_env[@]} -eq 0 ] || export "${__farmslot_env[@]}"',
    command,
    ')',
    ...after,
  ].join('\n');
}

/**
 * Boundary values known before launch, for terminal and native workers alike. The node adds the
 * ones it must read there: PATH, the private temp directory and the trial's runner homes.
 */
export function blindStaticEnvironment(trial: BlindTrialWorkerBoundary): Record<string, string> {
  const boundary = `${trial.capsule}/boundary`;
  const deny = shSingleQuote(`${boundary}/bin/deny`);
  const { providerRoot, browserCdpPort } = trial;
  const port = browserCdpPort ? String(browserCdpPort) : undefined;
  return {
    ...(providerRoot ? { [providerRoot.name]: providerRoot.root } : {}),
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
    // Only under Seatbelt: browser children must stay in it; preserve TMUX_PANE for hooks.
    ...(trial.seatbelt !== false ? { FARMSLOT_BLIND_SEATBELT: '1' } : {}),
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
  };
}

/**
 * Start a blind worker without GitHub credentials, under the capsule's sandbox
 * profile (blind-git.py) unless the trial launches without Seatbelt (proof).
 * Its gh, credential-helper and SSH-transport calls reach the capsule's
 * recording stand-ins, and Git's trace records refused transports.
 */
export function withBlindTrialBoundary(
  command: string,
  trial: BlindTrialWorkerBoundary,
  modelEnvironment: readonly string[] = [],
): string {
  const boundary = `${trial.capsule}/boundary`;
  const { providerRoot } = trial;
  const names = blindEnvironmentNames([
    ...modelEnvironment,
    ...(providerRoot ? [providerRoot.name] : []),
  ]);
  const seatbelt = trial.seatbelt !== false;
  // Every launch and reload starts here. A retained profile from an earlier Farmslot can leave
  // shared /tmp or other Claude trial homes readable; a current one denies listing them, and came
  // with the git wrapper. The homes are found outside the sandbox, which
  // may hide the directory above them, and tried inside it. The capsule is three levels below the
  // workspace, a home is `<workspace>/.farmslot-runtime/<checkout>/.blind-claude`.
  const runtimes = shSingleQuote(path.posix.join(trial.capsule, '../../../.farmslot-runtime'));
  const claudeHomes = `"$(/usr/bin/find ${runtimes} -maxdepth 2 -name .blind-claude 2>/dev/null)"`;
  const guard = [
    "IFS='\n'; set -f",
    'for denied in /private/tmp $1; do if /bin/ls "$denied" >/dev/null 2>&1; then',
    "echo 'This blind trial was prepared by an earlier Farmslot and could read files of other runs; start a new trial.' >&2",
    'exit 78; fi; done',
    'unset IFS denied; set +f; shift',
  ].join('\n');
  // Quoted conditional expansion preserves empty values, spaces and newlines,
  // and omits unset variables. No parent environment enumeration or logging.
  const environment = names.map((name) => `\${${name}+"${name}=$${name}"}`).join(' ');
  return [
    // Without a trial port the worker keeps the slot's CDP port, as an ordinary launch does.
    `unset ${trial.browserCdpPort ? 'CDP_PORT RECIPE_CDP_PORT ' : ''}FARMSLOT_BLIND_CDP_PORT FARMSLOT_BLIND_TRIAL FARMSLOT_BLIND_SEATBELT TMPPREFIX`,
    ...Object.entries(blindStaticEnvironment(trial)).map(
      ([name, value]) =>
        // Only single-digit flags and counts stay bare.
        `export ${name}=${/^[0-9]$/.test(value) ? value : shSingleQuote(value)}`,
    ),
    `export PATH=${shSingleQuote(`${boundary}/bin`)}:"$PATH"`,
    `TMPDIR="$(/usr/bin/readlink ${shSingleQuote(`${boundary}/tmp`)})"`,
    'export TMPDIR TMP="$TMPDIR" TEMP="$TMPDIR" FARMSLOT_BLIND_BROKER_DIR="$TMPDIR/broker" MAC_CHROMIUM_TMPDIR="$TMPDIR"',
    // Seatbelt denies the host broker socket in /tmp; the trial's broker binds in its own directory.
    `export CAPTURE_HELPER_SOCKET="$TMPDIR/broker/${CAPTURE_HELPER_SOCKET_NAME}"`,
    // The helper the node service runs, linked at preparation; a pane's own value only without
    // one. Either only while it is an executable file: a retained capsule can outlive its helper.
    '{ { [ -f "${CAPTURE_HELPER_PATH:-}" ] && [ -x "$CAPTURE_HELPER_PATH" ]; } || unset CAPTURE_HELPER_PATH; }',
    `{ h="$(/usr/bin/readlink ${shSingleQuote(`${boundary}/bin/capture-helper`)} 2>/dev/null)" && [ -f "$h" ] && [ -x "$h" ] && export CAPTURE_HELPER_PATH="$h"; unset h; }`,
    // Claude ignores TMPDIR and makes /tmp/claude-<uid>, which Seatbelt denies, for every command.
    // zsh ignores it too: heredocs go to $TMPPREFIX*, by default /tmp/zsh*.
    ...(seatbelt ? ['export CLAUDE_CODE_TMPDIR="$TMPDIR" TMPPREFIX="$TMPDIR/zsh"'] : []),
    // Seatbelt denies the operator's Pi home; an unconfigured Pi uses the trial's own.
    `{ [ -n "\${PI_CODING_AGENT_DIR:-}" ] || ! [ -L ${shSingleQuote(`${boundary}/pi-agent`)} ] || export PI_CODING_AGENT_DIR="$(/usr/bin/readlink ${shSingleQuote(`${boundary}/pi-agent`)})"; }`,
    // The same for Claude, whose home exists only for a sandboxed trial.
    `{ [ -n "\${CLAUDE_CONFIG_DIR:-}" ] || ! [ -L ${shSingleQuote(`${boundary}/claude-config`)} ] || export CLAUDE_CONFIG_DIR="$(/usr/bin/readlink ${shSingleQuote(`${boundary}/claude-config`)})"; }`,
    `/usr/bin/env -i ${environment} ${
      seatbelt
        ? `/usr/bin/sandbox-exec -f ${shSingleQuote(`${boundary}/sandbox.sb`)} /bin/sh -c ${shSingleQuote(`${guard}\n${command}`)} sh ${claudeHomes}`
        : `/bin/sh -c ${shSingleQuote(command)}`
    }`,
  ].join(' && ');
}

/** The capsule a relaunched worker of a blind trial must start under; reviewers keep their own launch. */
export function blindTrialWorkerBoundary(
  run: (Pick<Run, 'engineState' | 'flowType'> & Partial<Pick<Run, 'taskFile'>>) | null | undefined,
  role?: string | null,
): BlindTrialWorkerBoundary | undefined {
  if (!run || (role && role !== primaryRoleForFlow(run.flowType))) return undefined;
  const trial = run.engineState?.evalExperiment?.blind;
  const capsule = trial?.isolation?.capsulePath;
  const name = trial?.isolation?.providerRootEnv;
  const root = name && run.taskFile ? boundProviderRoot(path.dirname(run.taskFile)) : undefined;
  return usesEvalTrialCapsule(trial) && trial && capsule
    ? {
        capsule,
        baseSha: trial.baseSha,
        browserCdpPort: trial.isolation?.browserCdpPort,
        ...(name && root ? { providerRoot: { name, root } } : {}),
        seatbelt: usesBlindSeatbelt(trial),
      }
    : undefined;
}
