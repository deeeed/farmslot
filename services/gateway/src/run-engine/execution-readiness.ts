import type { Run } from '@farmslot/protocol';
import { currentProjectSources } from '@farmslot/slot-config';

import type { ProjectVars, SlotVars } from '../core/config.js';
import { withFarmGitConfig } from '../core/farm-git.js';
import { withMachineEnv } from '../core/project-env.js';
import { shellQuote } from '../core/tmux.js';
import {
  probeProviderRoots,
  providerRootBlocker,
  providerRootRequests,
} from '../host-services/provider-roots.js';
import {
  readReadinessTargetCommit,
  runReadinessProbe,
} from '../host-services/readiness-slot-ops.js';
import type { PrepareCommandError } from '../prepare/shared.js';
import { remoteBranchRefspec } from '../prepare/slot-tracking.js';
import { UNLOCK_STALE_INDEX_LOCK_COMMAND } from '../prepare/stale-index-lock.js';
import { wrapWorkerShellCommand } from '../runners/launch-command.js';

import { declaredRunCapabilityIds } from './declared-capabilities.js';
import { type NodePin, provisionNodePins } from './node-provisioning.js';
import { slotCapabilityBlocker, slotCapabilityCatalogs } from './slot-capability-requirements.js';
import {
  failedNodePin,
  inspectToolchain,
  readLaunchPackPins,
  toolchainProbeCommand,
} from './worker-toolchain-preflight.js';

/** How long a live Git command may keep the index lock before it blocks the run. */
const LOCK_WAIT_SECONDS = 5;

/** Files a version manager or package manager reads to pick a version, copied from a commit. */
const PIN_FILES = [
  '.node-version',
  '.nvmrc',
  '.ruby-version',
  '.tool-versions',
  '.yarnrc',
  '.yarnrc.yml',
  'package.json',
];
const PIN_DIRS = ['.yarn/plugins', '.yarn/releases'];
/** Only their presence matters: it names the package manager. */
const LOCKFILES = ['package-lock.json', 'pnpm-lock.yaml', 'yarn.lock'];

/** Runs that spend on a worker from a prepared checkout: dev, fix-bug, and any eval trial. */
export function needsExecutionReadiness(run: Pick<Run, 'flowType' | 'engineState'>): boolean {
  return (
    run.flowType === 'dev' || run.flowType === 'fix-bug' || Boolean(run.engineState?.evalExperiment)
  );
}

export class ExecutionReadinessRefusal extends Error implements PrepareCommandError {
  readonly failureKind = 'infra-readiness';
  constructor(slotId: string, blockers: readonly string[]) {
    super(
      `Infrastructure not ready on ${slotId}; no worker was started and the checkout was not changed. ${blockers.join(' ')}`,
    );
    this.name = 'ExecutionReadinessRefusal';
  }
}

/** The commit a run's checkout moves to, as prepare will resolve it. */
export interface ReadinessTarget {
  /** Asked of origin unless it is a commit the checkout already has. */
  remoteRef?: string;
  /** Used when origin has no such ref, or none was asked for. */
  localRef?: string;
  /** The run names this commit, so one that cannot be found is a refusal, not a new branch. */
  required?: true;
}

const PROBE_FUNCTIONS = String.raw`
pin_dir=
trap 'rm -rf "$pin_dir"' EXIT
trap 'exit 143' TERM INT HUP
copy_pins() {
  for file in ${PIN_FILES.join(' ')}; do
    if git cat-file -e "$1:$file" 2>/dev/null; then git show "$1:$file" > "$pin_dir/$file" || return 1; fi
  done
  for file in ${LOCKFILES.join(' ')}; do
    if git cat-file -e "$1:$file" 2>/dev/null; then : > "$pin_dir/$file"; fi
  done
  git -c core.quotePath=false ls-tree -r --name-only "$1" -- ${PIN_DIRS.join(' ')} > "$pin_dir/.pin-files" || return 1
  for file in .yarnrc .yarnrc.yml; do
    [ ! -f "$pin_dir/$file" ] || sed -nE "s/^[[:space:]]*(-[[:space:]]+)?(yarnPath:|path:|yarn-path)[[:space:]]+[\"']?([^\"'#]*[^\"'#[:space:]]).*/\3/p" "$pin_dir/$file" >> "$pin_dir/.pin-files"
  done
  while IFS= read -r file; do
    git cat-file -e "$1:$file" 2>/dev/null || continue
    mkdir -p "$pin_dir/$(dirname "$file")" && git show "$1:$file" > "$pin_dir/$file" || return 1
  done < "$pin_dir/.pin-files"
}
check_commit() {
  commit=$(git rev-parse --verify --quiet "$2^{commit}") || { printf 'unresolved\t%s\n' "$1"; return 0; }
  case " $checked " in *" $commit "*) return 0;; esac
  checked="$checked $commit"
  pin_dir=$(mktemp -d "$(dirname "$PWD")/.slot-readiness.XXXXXX" 2>/dev/null || mktemp -d) && copy_pins "$commit" || { printf 'unreadable\t%s\t%s\n' "$1" "$commit"; return 0; }
  if [ -n "$pack_pins" ] && [ ! -f "$pin_dir/.tool-versions" ]; then printf '%s\n' "$pack_pins" > "$pin_dir/.tool-versions"; fi
  if [ -f "$pin_dir/package.json" ] || [ -f "$pin_dir/.nvmrc" ] || [ -f "$pin_dir/.node-version" ] || grep -q '^nodejs' "$pin_dir/.tool-versions" 2>/dev/null; then
    printf 'toolchain\t%s\t%s\t%s\n' "$1" "$commit" "$(cd "$pin_dir" && probe_toolchain)"
  fi
  rm -rf "$pin_dir"
}
check_lock() {
  lock=$(git rev-parse --path-format=absolute --git-path index.lock) || { printf 'norepo\n'; return 0; }
  ${UNLOCK_STALE_INDEX_LOCK_COMMAND}
  tries=0
  while [ -e "$lock" ] && [ "$tries" -lt "$lock_tries" ]; do sleep 0.2; tries=$((tries + 1)); done
  [ -e "$lock" ] || return 0
  modified=$(stat -f %m "$lock" 2>/dev/null) || modified=$(stat -c %Y "$lock" 2>/dev/null) || modified=$(date +%s)
  if command -v lsof >/dev/null 2>&1; then holder=$(lsof -t "$lock" 2>/dev/null | tr '\n' ' '); [ -n "$holder" ] || holder=none; else holder=unknown; fi
  printf 'lock\t%s\t%s\t%s\n' "$(( $(date +%s) - modified ))" "$holder" "$lock"
}`;

export interface ReadinessProbe {
  repo: string;
  /** Left out for a run that never sets up or runs the default branch. */
  defaultBranch?: string;
  targetCommit?: string;
  programs: readonly string[];
  packPins: string;
  /** Check only that Node starts, for a run that sets up and runs nothing. */
  nodeOnly?: boolean;
  lockWaitSeconds?: number;
}

/**
 * Reads what a run needs from its slot, one tab-separated fact per line, without changing the
 * checkout. The one thing it removes is an index lock whose Git command is provably gone. Each
 * commit's version files are copied to a temp directory and resolved there, so a pin is checked
 * before anything checks that commit out. That directory sits beside the checkout,
 * where a version manager finds the same parent pins. The index lock is read by path: a Git
 * command run with optional locks off succeeds while an orphaned lock is there.
 */
export function readinessProbeCommand(probe: ReadinessProbe): string {
  const commits = [
    ...(probe.defaultBranch ? [['main', `refs/remotes/origin/${probe.defaultBranch}`]] : []),
    ...(probe.targetCommit ? [['target', probe.targetCommit]] : []),
  ];
  return [
    `cd ${shellQuote(probe.repo)} || exit 1`,
    `lock_tries=${Math.round((probe.lockWaitSeconds ?? LOCK_WAIT_SECONDS) * 5)}; checked=; pack_pins=${shellQuote(probe.packPins.trim())}`,
    `probe_toolchain() { ${toolchainProbeCommand(probe.packPins, { beforeSetup: true, nodeOnly: probe.nodeOnly })}; }`,
    PROBE_FUNCTIONS.trim(),
    'check_lock',
    `for program in ${probe.programs.map(shellQuote).join(' ')}; do command -v "$program" >/dev/null 2>&1 || printf 'missing\\t%s\\n' "$program"; done`,
    ...commits.map(([label, ref]) => `check_commit ${label} ${shellQuote(ref!)}`),
    `printf 'done\\n'`,
  ].join('\n');
}

const COMMIT_USE: Record<string, string> = {
  main: 'the default branch, used for setup and cleanup',
  target: "the run's target commit",
};

export interface ReadinessReport {
  blockers: string[];
  notes: string[];
  /** Pins of the blockers where Node itself could not start: an install may clear those. */
  failedNodePins: NodePin[];
}

export function readReadinessReport(
  stdout: string,
  context: Pick<SlotVars, 'slotId' | 'machine'>,
): ReadinessReport {
  const blockers: string[] = [];
  const notes: string[] = [];
  const failedNodePins: NodePin[] = [];
  const lines = stdout.split('\n').filter(Boolean);
  if (lines.at(-1) !== 'done') blockers.push('The readiness check stopped before it finished.');
  for (const line of lines) {
    const [fact, ...fields] = line.split('\t');
    const commit = `${COMMIT_USE[fields[0]!]} (${fields[1]?.slice(0, 12)})`;
    if (fact === 'norepo') blockers.push('The slot checkout is not a Git repository.');
    else if (fact === 'lock') {
      const [age, holder, lock] = fields;
      const owner =
        holder === 'none'
          ? 'no process has it open'
          : holder === 'unknown'
            ? 'its holder is unknown because lsof is not installed'
            : `held by process ${holder!.trim()}`;
      blockers.push(
        `Git index lock ${lock} is ${age}s old and ${owner}. Confirm no Git command is still running there, remove the lock by hand, then start the run again.`,
      );
    } else if (fact === 'missing')
      blockers.push(
        `${fields[0]} is missing from the worker shell on ${context.machine}. Install it or add it to the pool env.PATH, then start the run again.`,
      );
    else if (fact === 'unreadable') blockers.push(`Could not read the version files of ${commit}.`);
    else if (fact === 'unresolved')
      notes.push(
        `${COMMIT_USE[fields[0]!]} is not in the checkout, so its versions were not checked`,
      );
    else if (fact === 'toolchain') {
      const observed = fields.slice(2).join('\t');
      if (!observed) {
        blockers.push(`The tool versions of ${commit} could not be checked.`);
        continue;
      }
      const result = inspectToolchain(observed, context.slotId);
      if (result.status === 'mismatch') {
        blockers.push(`On ${context.machine}, for ${commit}: ${result.detail}`);
        const pin = failedNodePin(observed);
        if (pin) failedNodePins.push(pin);
      } else if (result.status === 'unverified') notes.push(`${commit}: ${result.detail}`);
    }
  }
  return { blockers, notes, failedNodePins };
}

export interface ExecutionReadinessInput {
  run: Run;
  vars: SlotVars;
  projectVars?: ProjectVars;
  defaultBranch: string;
  target?: ReadinessTarget;
  /** The worker only reads the target commit: no provider, capability or tool version is needed. */
  readOnly?: boolean;
  lockWaitSeconds?: number;
  signal?: AbortSignal;
  onStep: (detail: string) => void;
}

/** Refreshes the default branch, as prepare is about to, and resolves the target commit. */
function resolveTargetCommand(repo: string, defaultBranch: string, target?: ReadinessTarget) {
  const verify = (ref: string) => `git rev-parse --verify --quiet ${shellQuote(`${ref}^{commit}`)}`;
  const attempts = [
    ...(target?.remoteRef && /^[0-9a-f]{40}$/i.test(target.remoteRef)
      ? [verify(target.remoteRef)]
      : []),
    ...(target?.remoteRef
      ? [
          `{ git fetch --quiet --no-tags origin ${shellQuote(target.remoteRef)} && ${verify('FETCH_HEAD')}; }`,
        ]
      : []),
    ...(target?.localRef ? [verify(target.localRef)] : []),
    'true',
  ];
  return withFarmGitConfig(
    `cd ${shellQuote(repo)} && { git fetch --quiet origin ${shellQuote(remoteBranchRefspec(defaultBranch))}; ${attempts.join(' || ')}; }`,
  );
}

/**
 * Refuses a run whose slot cannot execute it, before prepare changes anything and before a worker
 * or model starts: an index lock left behind, a Node, package manager or program the worker shell
 * cannot run, a recipe provider its root does not load (PROVIDER_MISSING), or a
 * browser or device the run requires and the slot does not offer. Apart from an
 * index lock whose Git command is provably gone, and a pinned Node that asdf can add beside the
 * installed ones when nothing else blocks the run, it repairs nothing. Prepare may be
 * what starts a browser or app, so live health is not read here:
 * dispatch checks it, still before the worker starts, when it acquires what the template declares.
 * A run told to skip prepare skips this too; no health gate is attached to that choice (ADR-037).
 */
export async function assertExecutionReadiness(input: ExecutionReadinessInput): Promise<void> {
  const { run, vars, projectVars, signal } = input;
  if (!needsExecutionReadiness(run)) return;
  const bound = Boolean(currentProjectSources() ?? projectVars?.sourceContext);
  const packPins = projectVars
    ? await readLaunchPackPins({ fixturesDir: projectVars.projectFixturesDir, bound })
    : null;
  // A bound execution takes its provider from the source lock, never from the pool root.
  const providers =
    bound || input.readOnly
      ? []
      : providerRootRequests([projectVars?.projectJson.recipe?.provider], vars.machineEnv);
  // A failed fetch is prepare's own to report; the commits already here are still checked.
  const targetCommit = await readReadinessTargetCommit(
    vars,
    resolveTargetCommand(vars.remoteRepo, input.defaultBranch, input.target),
    signal,
  );
  if (signal?.aborted) throw new Error('Prepare cancelled');
  if (!targetCommit && input.target?.required)
    throw new ExecutionReadinessRefusal(vars.slotId, [
      `The run's target commit ${input.target.remoteRef ?? input.target.localRef} is not in the checkout and could not be fetched from origin, so its tool versions cannot be checked.`,
    ]);
  const probe = readinessProbeCommand({
    repo: vars.remoteRepo,
    ...(input.readOnly ? { nodeOnly: true } : { defaultBranch: input.defaultBranch }),
    ...(targetCommit ? { targetCommit } : {}),
    programs: ['git', 'python3', ...(run.transport === 'native' ? ['ps'] : ['tmux', 'lsof'])],
    // The fixtures that would bring the pack's pins into the checkout are not synced for a reader.
    packPins: (!input.readOnly && packPins) || '',
    lockWaitSeconds: input.lockWaitSeconds,
  });
  const inWorkerShell = (script: string) =>
    wrapWorkerShellCommand(withMachineEnv(`/bin/sh -c ${shellQuote(script)}`, vars), {
      vars,
      projectVars,
      projectJson: projectVars?.projectJson ?? {},
      runDomain: run.domain,
    });
  const readReport = async () => {
    const result = await runReadinessProbe(vars, inWorkerShell(probe), signal);
    if (signal?.aborted) throw new Error('Prepare cancelled');
    if ('failure' in result) throw new ExecutionReadinessRefusal(vars.slotId, [result.failure]);
    return readReadinessReport(result.stdout, vars);
  };
  const [observed, providerRoots] = await Promise.all([
    readReport(),
    probeProviderRoots(vars, providers),
  ]);
  const slotBlockers = providerRoots.flatMap(
    (probed) => providerRootBlocker(probed, vars.machine) ?? [],
  );
  const capabilityIds = input.readOnly
    ? []
    : await declaredRunCapabilityIds(run, vars, projectVars);
  if (capabilityIds.length) {
    const catalogs = await slotCapabilityCatalogs([vars.slotId], capabilityIds);
    const blocker = slotCapabilityBlocker(vars.slotId, capabilityIds, catalogs);
    if (blocker) slotBlockers.push(`${blocker}.`);
  }
  // An install cannot admit a run that something else already refuses.
  const { blockers, notes } = slotBlockers.length
    ? observed
    : await provisionMissingNode(observed, input, inWorkerShell, readReport);
  blockers.push(...slotBlockers);
  if (blockers.length) throw new ExecutionReadinessRefusal(vars.slotId, blockers);
  input.onStep(
    [
      `Index lock, worker toolchain${providers.length ? ', recipe provider' : ''} and programs are ready`,
      ...notes,
      ...(capabilityIds.length ? [`capabilities available: ${capabilityIds.join(', ')}`] : []),
    ].join('; '),
  );
}

/** Installs the Node pins that are a report's only blockers, then reads the slot once more. */
async function provisionMissingNode(
  observed: ReadinessReport,
  { vars, signal, onStep }: ExecutionReadinessInput,
  inWorkerShell: (script: string) => string,
  readReport: () => Promise<ReadinessReport>,
): Promise<ReadinessReport> {
  const pins = observed.failedNodePins;
  if (!pins.length || pins.length !== observed.blockers.length) return observed;
  const provisioned = await provisionNodePins({ vars, pins, inWorkerShell, signal, onStep });
  if (signal?.aborted) throw new Error('Prepare cancelled');
  if ('failure' in provisioned)
    return { ...observed, blockers: [...observed.blockers, provisioned.failure] };
  const report = await readReport();
  if (report.failedNodePins.length)
    report.blockers.push(
      `Node ${provisioned.versions.join(', ')} is installed, but the worker shell still does not select it. A major.minor pin needs ASDF_NODEJS_LEGACY_FILE_DYNAMIC_STRATEGY=latest_installed in the project command_env and legacy_version_file = yes in ~/.asdfrc; asdf reads .tool-versions literally.`,
    );
  return report;
}
