// Native build coverage: which hosts can install the build a pinned eval trial starts from.
// Asks the project's read-only `native_coverage` hook; nothing here builds, downloads or installs.
import {
  EVAL_COVERAGE_HOST_BUDGET_MS,
  EVAL_COVERAGE_MAX_CASES,
  type EvalCaseCoverage,
  type EvalCoverageCase,
  type EvalCoveragePreflightParams,
  type EvalCoveragePreflightResult,
  type EvalHostCoverage,
  type EvalMissingNativeBuild,
  type SlotStatus,
} from '@farmslot/protocol';

import {
  execOnSlot,
  expandHook,
  loadProjectVars,
  loadSlotVars,
  type ProjectVars,
  withProjectMachineEnv,
} from '../core/index.js';
import { GatewayMethodError } from '../core/method-error.js';
import { slotReadFileIfExists } from '../core/slot-io.js';
import { shellQuote } from '../core/tmux.js';
import { loadFleetStatus } from '../fleet/state.js';
import { blindHistoryGitDirExports } from '../prepare/pinned-prepare.js';
import { getRun } from '../runs/store.js';

import { FULL_COMMIT } from './blind-inputs.js';
import { type BuildCoverage, parseCoverageReport } from './native-coverage-report.js';
import { usesEvalTrialCapsule } from './trial-policy.js';

export const NATIVE_COVERAGE_HOOK = 'native_coverage';

/** Checkouts asked per host: a commit one of them never fetched can still be in the next. */
const MAX_SLOTS_PER_HOST = 3;

interface HostTarget {
  machine: string;
  platform: string;
  slots: SlotStatus[];
  bases: Set<string>;
}

type CoverageCase = EvalCoverageCase & { id: string };

const hostKey = (machine: string, platform: string) => `${machine}\0${platform}`;

export function projectReportsNativeCoverage(project: ProjectVars): boolean {
  return Boolean(project.projectJson.hooks?.[NATIVE_COVERAGE_HOOK]);
}

/** The project's slots a trial could be placed on. */
export async function dispatchableProjectSlots(project: string): Promise<SlotStatus[]> {
  return (await loadFleetStatus()).slots.filter(
    (slot) =>
      slot.project === project &&
      slot.enabled &&
      slot.lifecycle !== 'disabled' &&
      !slot.missingFromPool &&
      !slot.configError,
  );
}

function invalid(message: string): GatewayMethodError {
  return new GatewayMethodError(
    'INVALID_PARAMS',
    `Invalid eval.coverage.preflight params: ${message}`,
  );
}

function isNameList(value: unknown): boolean {
  return (
    value === undefined ||
    (Array.isArray(value) &&
      value.length > 0 &&
      value.every((name) => typeof name === 'string' && name.trim()))
  );
}

function isOptionalName(value: unknown): boolean {
  return value === undefined || (typeof value === 'string' && value.trim() !== '');
}

function normalizeCases(params: EvalCoveragePreflightParams): CoverageCase[] {
  if (typeof params?.project !== 'string' || !params.project.trim())
    throw invalid('missing project');
  if (!Array.isArray(params.cases) || !params.cases.length) throw invalid('cases is empty');
  if (params.cases.length > EVAL_COVERAGE_MAX_CASES)
    throw invalid(`at most ${EVAL_COVERAGE_MAX_CASES} cases, got ${params.cases.length}`);
  if (!isOptionalName(params.platform)) throw invalid('platform must be a non-empty string');
  if (!isNameList(params.machines)) throw invalid('machines must be a non-empty list of names');
  const seen = new Set<string>();
  return params.cases.map((entry, index) => {
    if (typeof entry?.baseSha !== 'string' || !FULL_COMMIT.test(entry.baseSha))
      throw invalid(`cases[${index}].baseSha must be a full commit id`);
    if (!isOptionalName(entry.id) || !isOptionalName(entry.platform))
      throw invalid(`cases[${index}] id and platform must be non-empty strings`);
    if (!isNameList(entry.machines))
      throw invalid(`cases[${index}].machines must be a non-empty list of names`);
    const id = entry.id ?? entry.baseSha;
    if (seen.has(id)) throw invalid(`duplicate case ${id}; give each case its own id`);
    seen.add(id);
    return {
      id,
      baseSha: entry.baseSha,
      platform: entry.platform ?? params.platform,
      machines: entry.machines ?? params.machines,
    };
  });
}

/**
 * Exports that point a hook at the history behind a blind capsule, or undefined when this slot's
 * Git cannot answer: a capsule holds no ancestors, so asking it would report a false miss.
 */
async function slotHistoryExports(
  slot: SlotStatus,
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
): Promise<string[] | undefined> {
  const run = slot.currentRunId ? getRun(slot.currentRunId) : undefined;
  const blind = run?.engineState?.evalExperiment?.blind;
  if (!usesEvalTrialCapsule(blind)) return [];
  const isolation = blind?.isolation;
  // Until it is verified, isolation is still moving the checkout's Git.
  if (!isolation?.verifiedAt) return undefined;
  return blindHistoryGitDirExports(
    vars,
    { blindCapsulePath: isolation.capsulePath },
    slotReadFileIfExists,
  );
}

async function askSlot(
  project: ProjectVars,
  slot: SlotStatus,
  bases: string[],
  timeout: number,
  signal: AbortSignal,
): Promise<{ reports: Map<string, BuildCoverage> } | { failure: string }> {
  try {
    const vars = await loadSlotVars(slot.slot);
    const history = await slotHistoryExports(slot, vars);
    if (!history) return { failure: `slot ${slot.slot} is preparing a blind capsule` };
    const { projectJson } = project;
    const command = [
      `cd ${shellQuote(vars.remoteRepo)}`,
      `export FARMSLOT_COVERAGE_BASE_SHAS=${shellQuote(bases.join(' '))}`,
      ...history,
      expandHook(NATIVE_COVERAGE_HOOK, projectJson, vars, project),
    ].join(' && ');
    const result = await execOnSlot(
      vars,
      withProjectMachineEnv(command, vars, projectJson, project),
      { timeout, signal, selectNodeSupport: false },
    );
    return parseCoverageReport(result);
  } catch (error) {
    // An unreachable host is a result of this check, reported as `unverified`, never as covered.
    return { failure: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * One deadline for the whole question: slot config, history and bundle delivery each wait outside
 * the command's own timeout. The abort stops the command and its retries.
 */
async function askSlotWithin(
  project: ProjectVars,
  slot: SlotStatus,
  bases: string[],
  budgetMs: number,
): ReturnType<typeof askSlot> {
  const stop = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<{ failure: string }>((resolve) => {
    timer = setTimeout(() => {
      resolve({ failure: `slot ${slot.slot} did not answer in time` });
      stop.abort();
    }, budgetMs);
  });
  try {
    return await Promise.race([askSlot(project, slot, bases, budgetMs, stop.signal), expired]);
  } finally {
    clearTimeout(timer);
  }
}

const slotRank = (slot: SlotStatus) =>
  slot.lifecycle === 'ready' && !slot.currentRunId ? 0 : slot.currentRunId ? 1 : 2;

/** One hook call answers every base for the host; more slots are asked only about leftovers. */
async function probeHost(
  project: ProjectVars,
  target: HostTarget,
  budgetMs: number,
): Promise<Map<string, EvalHostCoverage>> {
  const deadline = Date.now() + budgetMs;
  const { machine, platform } = target;
  const answers = new Map<string, EvalHostCoverage>();
  let open = [...target.bases];
  const slots = [...target.slots].sort((a, b) => slotRank(a) - slotRank(b));
  for (const slot of slots.slice(0, MAX_SLOTS_PER_HOST)) {
    const remaining = deadline - Date.now();
    if (!open.length || remaining <= 0) break;
    const answer = await askSlotWithin(project, slot, open, remaining);
    for (const base of open) {
      const report: BuildCoverage =
        'failure' in answer
          ? { status: 'unverified', detail: answer.failure }
          : (answer.reports.get(base) ?? {
              status: 'unverified',
              detail: `the ${NATIVE_COVERAGE_HOOK} hook did not report this commit`,
            });
      // The first slot's reason stands when no later slot can answer either.
      if (report.status !== 'unverified' || !answers.has(base))
        answers.set(base, { machine, platform, slotId: slot.slot, ...report });
    }
    open = open.filter((base) => answers.get(base)?.status === 'unverified');
  }
  return answers;
}

function hostTargets(cases: CoverageCase[], slots: SlotStatus[]) {
  const targets = new Map<string, HostTarget>();
  const keysByCase = cases.map((entry) => {
    const keys = new Set<string>();
    for (const slot of slots) {
      if (entry.platform && slot.platform !== entry.platform) continue;
      if (entry.machines && !entry.machines.includes(slot.machine)) continue;
      const key = hostKey(slot.machine, slot.platform);
      keys.add(key);
      const target = targets.get(key) ?? {
        machine: slot.machine,
        platform: slot.platform,
        slots: slots.filter((s) => s.machine === slot.machine && s.platform === slot.platform),
        bases: new Set<string>(),
      };
      target.bases.add(entry.baseSha);
      targets.set(key, target);
    }
    return keys;
  });
  return { targets, keysByCase };
}

function caseStatus(hosts: EvalHostCoverage[]): EvalCaseCoverage['status'] {
  if (hosts.some((host) => host.status === 'covered')) return 'covered';
  return hosts.some((host) => host.status === 'missing-native-build')
    ? 'missing-native-build'
    : 'unverified';
}

/** Hosts a case names that have no slot to ask, so a mistyped machine never reads as covered. */
function absentHosts(entry: CoverageCase, hosts: EvalHostCoverage[]): EvalHostCoverage[] {
  return (entry.machines ?? [])
    .filter((machine) => !hosts.some((host) => host.machine === machine))
    .map((machine) => ({
      machine,
      ...(entry.platform ? { platform: entry.platform } : {}),
      status: 'unverified' as const,
      detail: `no enabled ${entry.platform ? `${entry.platform} ` : ''}slot of this project on ${machine}`,
    }));
}

function missingBuilds(cases: EvalCaseCoverage[]): EvalMissingNativeBuild[] {
  const groups = new Map<string, EvalMissingNativeBuild>();
  for (const entry of cases) {
    if (entry.status !== 'missing-native-build') continue;
    for (const host of entry.hosts) {
      if (host.status !== 'missing-native-build') continue;
      const { platform, nativeFingerprint } = host;
      const key = `${platform}\0${nativeFingerprint ?? entry.baseSha}`;
      const group = groups.get(key) ?? {
        platform,
        ...(nativeFingerprint ? { nativeFingerprint } : {}),
        machines: [],
        caseIds: [],
      };
      if (!group.machines.includes(host.machine)) group.machines.push(host.machine);
      if (!group.caseIds.includes(entry.id)) group.caseIds.push(entry.id);
      groups.set(key, group);
    }
  }
  return [...groups.values()];
}

/** Coverage of `params.cases` on `slots`; hosts are asked in parallel. */
export async function nativeCoverageOn(
  project: ProjectVars,
  slots: SlotStatus[],
  params: EvalCoveragePreflightParams,
  budgetMs = EVAL_COVERAGE_HOST_BUDGET_MS,
): Promise<EvalCoveragePreflightResult> {
  const cases = normalizeCases(params);
  const { targets, keysByCase } = hostTargets(cases, slots);
  const answers = new Map(
    await Promise.all(
      [...targets].map(
        async ([key, target]) => [key, await probeHost(project, target, budgetMs)] as const,
      ),
    ),
  );
  const results = cases.map((entry, index): EvalCaseCoverage => {
    const asked = [...keysByCase[index]].flatMap(
      (key) => answers.get(key)?.get(entry.baseSha) ?? [],
    );
    const hosts = [...asked, ...absentHosts(entry, asked)];
    return { id: entry.id, baseSha: entry.baseSha, status: caseStatus(hosts), hosts };
  });
  return {
    project: params.project,
    covered: results.every((entry) => entry.status === 'covered'),
    cases: results,
    missingBuilds: missingBuilds(results),
  };
}

export async function evalCoveragePreflight(
  params: EvalCoveragePreflightParams,
): Promise<EvalCoveragePreflightResult> {
  normalizeCases(params);
  const project = await loadProjectVars(params.project);
  if (!projectReportsNativeCoverage(project))
    throw new GatewayMethodError(
      'NATIVE_COVERAGE_UNSUPPORTED',
      `Project ${params.project} declares no hooks.${NATIVE_COVERAGE_HOOK}, so its native build coverage cannot be checked.`,
      { userAction: `Declare hooks.${NATIVE_COVERAGE_HOOK} in the project's project.json.` },
    );
  return nativeCoverageOn(project, await dispatchableProjectSlots(params.project), params);
}
