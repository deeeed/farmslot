import { readFileSync } from 'node:fs';
import path from 'node:path';

import { type EvalProofSource, primaryRoleForFlow, type Run } from '@farmslot/protocol';
import type { FarmPaths, legacyRemoteFarmPaths } from '@farmslot/protocol/node/farm-paths';

import { runnerLaunchDir } from '../../../../scripts/lib/runner-runtime.cjs';
import { shSingleQuote } from '../../../../scripts/lib/shell-quote.mjs';
import { withFarmGitConfig } from '../core/farm-git.js';

import { usesEvalTrialCapsule } from './trial-policy.js';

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

const script = readFileSync(new URL('./blind-git.py', import.meta.url), 'utf8');

export function buildBlindGitCommand(
  action: 'plan' | 'isolate' | 'boundary' | 'verify' | 'probe' | 'restore' | 'park-ignored',
  spec: BlindGitSpec,
): string {
  // Each slot's launch directory, own slot first, as tmux-launch-script.ts writes it.
  const launchDirs = [spec.repo, ...(spec.siblingRepos ?? [])].map(runnerLaunchDir);
  return withFarmGitConfig(
    `python3 - ${shSingleQuote(JSON.stringify({ ...spec, launchDirs, action }))} <<'FARMSLOT_BLIND_GIT_PY'\n${script}\nFARMSLOT_BLIND_GIT_PY`,
  );
}

export type BlindTrialWorkerBoundary = Pick<BlindGitSpec, 'capsule' | 'baseSha'> & {
  browserCdpPort?: number;
  /** Frozen project domain values (blindProjectEnvironment), e.g. its library selection. */
  projectEnvironment?: Readonly<Record<string, string>>;
};

/** Set by this wrapper, never admitted with ambient or project values. */
const BLIND_WRAPPER_ENVIRONMENT = [
  'GH_CONFIG_DIR',
  'ZDOTDIR',
  'GIT_TERMINAL_PROMPT',
  'FARMSLOT_CI_BASE_REF',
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
];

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
  'NVM_DIR',
  'VOLTA_HOME',
  'COREPACK_HOME',
  'CI',
  'NODE_ENV',
  'PYTHONDONTWRITEBYTECODE',
  ...BLIND_WRAPPER_ENVIRONMENT,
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
 * Names a domain's frozen project values never replace: the wrapper's and the
 * launch shells' own, and names that change how a process loads code.
 */
export function isBlindCapsuleOwnedName(name: string): boolean {
  return (
    /^(GIT_|GH_|SSH_|TMUX|DYLD_|LD_)/.test(name) ||
    BLIND_WRAPPER_ENVIRONMENT.includes(name) ||
    BLIND_LAUNCH_SHELL_ENVIRONMENT.includes(name) ||
    ['TMP', 'TEMP', 'PI_CODING_AGENT_DIR', 'NODE_OPTIONS', 'BASH_ENV', 'ENV'].includes(name)
  );
}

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
 * Start a blind worker without GitHub credentials, under the capsule's sandbox
 * profile (blind-git.py). Its gh, credential-helper and SSH-transport calls
 * reach the capsule's recording stand-ins, and Git's trace records refused transports.
 */
export function withBlindTrialBoundary(
  command: string,
  trial: BlindTrialWorkerBoundary,
  modelEnvironment: readonly string[] = [],
): string {
  const boundary = `${trial.capsule}/boundary`;
  const deny = shSingleQuote(`${boundary}/bin/deny`);
  const project = Object.fromEntries(
    Object.entries(trial.projectEnvironment ?? {}).filter(
      ([name]) => !isBlindCapsuleOwnedName(name),
    ),
  );
  const names = blindEnvironmentNames([...modelEnvironment, ...Object.keys(project)]).filter(
    (name) => !Object.hasOwn(project, name),
  );
  // Quoted conditional expansion preserves empty values, spaces and newlines,
  // and omits unset variables. No parent environment enumeration or logging.
  // Frozen project values are literal, so pool or inherited values cannot replace them.
  const environment = [
    ...names.map((name) => `\${${name}+"${name}=$${name}"}`),
    ...Object.entries(project).map(([name, value]) => shSingleQuote(`${name}=${value}`)),
  ].join(' ');
  return [
    'unset CDP_PORT RECIPE_CDP_PORT FARMSLOT_BLIND_CDP_PORT',
    `export FARMSLOT_CI_BASE_REF=${shSingleQuote(trial.baseSha)}`,
    `export GH_CONFIG_DIR=${shSingleQuote(`${boundary}/gh-config`)}`,
    // zsh always reads $ZDOTDIR/.zshenv; home startup files export operator secrets.
    `export ZDOTDIR=${shSingleQuote(`${boundary}/shell`)}`,
    `export PATH=${shSingleQuote(`${boundary}/bin`)}:"$PATH"`,
    `TMPDIR="$(/usr/bin/readlink ${shSingleQuote(`${boundary}/tmp`)})"`,
    'export TMPDIR TMP="$TMPDIR" TEMP="$TMPDIR" FARMSLOT_BLIND_BROKER_DIR="$TMPDIR/broker" MAC_CHROMIUM_TMPDIR="$TMPDIR"',
    // Seatbelt denies the operator's Pi home; an unconfigured Pi uses the trial's own.
    `{ [ -n "\${PI_CODING_AGENT_DIR:-}" ] || ! [ -L ${shSingleQuote(`${boundary}/pi-agent`)} ] || export PI_CODING_AGENT_DIR="$(/usr/bin/readlink ${shSingleQuote(`${boundary}/pi-agent`)})"; }`,
    'export GIT_TERMINAL_PROMPT=0',
    // Browser children must stay in this seatbelt; preserve TMUX_PANE for hooks.
    'export FARMSLOT_BLIND_SEATBELT=1',
    ...(trial.browserCdpPort
      ? [
          `export FARMSLOT_BLIND_CDP_PORT=${shSingleQuote(String(trial.browserCdpPort))} RECIPE_CDP_PORT=${shSingleQuote(String(trial.browserCdpPort))} CDP_PORT=${shSingleQuote(String(trial.browserCdpPort))}`,
        ]
      : []),
    // Records transports the isolated repository refuses, for any git binary.
    `export GIT_TRACE2_EVENT=${shSingleQuote(`${boundary}/git-trace.jsonl`)} GIT_TRACE2_EVENT_NESTING=1`,
    `export GIT_SSH_COMMAND=${shSingleQuote(`${deny} ssh`)}`,
    // An empty helper clears inherited helpers such as a keychain.
    'export GIT_CONFIG_COUNT=2 GIT_CONFIG_KEY_0=credential.helper GIT_CONFIG_VALUE_0= GIT_CONFIG_KEY_1=credential.helper',
    `export GIT_CONFIG_VALUE_1=${shSingleQuote(`!${deny} credential`)}`,
    `/usr/bin/env -i ${environment} /usr/bin/sandbox-exec -f ${shSingleQuote(`${boundary}/sandbox.sb`)} /bin/sh -c ${shSingleQuote(command)}`,
  ].join(' && ');
}

/** The capsule a relaunched worker of a blind trial must start under; reviewers keep their own launch. */
export function blindTrialWorkerBoundary(
  run: Run | null | undefined,
  role?: string | null,
): BlindTrialWorkerBoundary | undefined {
  if (!run || (role && role !== primaryRoleForFlow(run.flowType))) return undefined;
  const trial = run.engineState?.evalExperiment?.blind;
  const capsule = trial?.isolation?.capsulePath;
  return usesEvalTrialCapsule(trial) && trial && capsule
    ? {
        capsule,
        baseSha: trial.baseSha,
        browserCdpPort: trial.isolation?.browserCdpPort,
        projectEnvironment: trial.isolation?.projectEnvironment,
      }
    : undefined;
}
