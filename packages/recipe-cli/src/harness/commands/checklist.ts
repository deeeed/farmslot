// checklist — expose @farmslot/agent-runtime checklist progress through the
// host's front door: `mark <task-dir> <step>` and, when the host stages them,
// `closeout <task-dir>`.
import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

import { HANDOFF_INPUT } from '@farmslot/agent-runtime';
import {
  enumerateChecklistCheckboxes,
  isTerminalWorkerSignalStatus,
  type SubtaskIndex,
  type WorkerSignal,
} from '@farmslot/protocol';

import { harnessHost } from '../host.js';
import { shellQuoteArg } from '../parse-args.js';
import { EXIT } from '../shared.js';

const require = createRequire(import.meta.url);
const MARK_SCRIPT = require.resolve('@farmslot/agent-runtime/scripts/mark-checklist-step.cjs');
// The engine tells one command's review rows apart by the process that ran `mark`.
const { markCallerEnv } = require('@farmslot/agent-runtime/scripts/review-row-marks.cjs') as {
  markCallerEnv(): NodeJS.ProcessEnv;
};
// The runtime owns which checklist and signal a task directory marks. An absent
// checklist-target.json means the worker default; only a role switch writes it,
// and an invalid one is an error the resolver raises rather than a silent
// fallback to a different file than the one gateway progress counts.
const { resolveChecklistPaths } =
  require('@farmslot/agent-runtime/scripts/checklist-target.cjs') as {
    resolveChecklistPaths: (taskDir: string) => {
      taskPath: string;
      signalPath: string;
      target: { checklist: string; signal: string };
    };
  };
const { resolveChecklistTargetWithOverrides } =
  require('@farmslot/agent-runtime/scripts/checklist-target.cjs') as {
    resolveChecklistTargetWithOverrides: (
      taskDir: string,
      overrides: ChecklistTargetOverrides,
    ) => {
      checklist: string;
      signal: string;
    };
  };

const { readFrozenTerminalContract } =
  require('@farmslot/agent-runtime/scripts/checklist-target.cjs') as {
    readFrozenTerminalContract: (taskDir: string, checklist: string) => unknown;
  };
// One signal writer for every path, so bytes and mode cannot drift.
const { writeSignal } = require('@farmslot/agent-runtime/scripts/mark-io.cjs') as {
  writeSignal: (signalPath: string, signal: unknown) => void;
};
// The one "evidence is newer than the claim" rule completion enforces.
const { claimOlderThanEvidence } =
  require('@farmslot/agent-runtime/scripts/proof-artifacts.cjs') as {
    claimOlderThanEvidence: (
      taskDir: string,
      checklist: string,
      stepNumber: number,
      contract: unknown,
      signalFile: string,
    ) => object | null;
  };

interface ChecklistTargetOverrides {
  checklist?: string;
  signal?: string;
}
const { deterministicChecks } =
  require('@farmslot/agent-runtime/scripts/worker-terminal-contract.cjs') as {
    deterministicChecks: {
      // False when the step declares no deterministic check; throws when the check fails.
      execute: (taskDir: string, checklist: string, stepNumber: number) => boolean;
    };
  };
const { readSubtaskIndex, SubtaskRefusal } =
  require('@farmslot/agent-runtime/scripts/subtask-unit.cjs') as {
    readSubtaskIndex: (taskDir: string) => SubtaskIndex | null;
    SubtaskRefusal: new (...args: unknown[]) => Error & { code: number };
  };

const CHECKLIST_VALUE_OPTIONS = new Set([
  '--reason',
  '--checklist',
  '--signal',
  '--config',
  '--destination',
  '--metadata',
  '--who',
  '--report',
  '--var',
  '--step',
  '--from',
]);

/** A checklist row whose label matches `label` cannot be marked until `ready`. */
export interface ChecklistStepGate {
  label: RegExp;
  // Prints its own recovery and returns false while the step is blocked.
  ready(taskDir: string, step: string): boolean;
}

export interface ChecklistCommandOptions {
  // Stage the task's learning package (`closeout <task-dir>`, and after a
  // successful complete/no-change mark, or a numbered mark on the completion row
  // that completed the run). Absent: closeout is not offered.
  closeout?(
    taskDir: string,
    args: readonly string[],
    stdio: 'inherit' | 'pipe',
  ):
    | SpawnSyncReturns<string>
    | {
        status: number | null;
        error?: Error;
      };
  // Gates on numbered steps.
  stepGates?: readonly ChecklistStepGate[];
  // Before a `complete` mark is forwarded (teach the closure artifacts, say), or
  // after a numbered mark on the completion row completed the run. It must only
  // inform: a throw there would fail a finished run.
  beforeComplete?(taskDir: string): void;
}

function parseChecklistArgv(argv: string[]): {
  action?: string;
  taskDir?: string;
  step?: string;
  forwarded: string[];
  targetOverrides: ChecklistTargetOverrides;
} {
  const positionals: Array<{ index: number; value: string }> = [];
  const targetOverrides: ChecklistTargetOverrides = {};
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] ?? '';
    if (arg.startsWith('-')) {
      const option = arg.split('=', 1)[0] ?? arg;
      if (option === '--checklist' || option === '--signal') {
        const value = arg.includes('=') ? arg.slice(arg.indexOf('=') + 1) : argv[index + 1];
        targetOverrides[option === '--checklist' ? 'checklist' : 'signal'] = value;
      }
      if (CHECKLIST_VALUE_OPTIONS.has(option) && !arg.includes('=')) index += 1;
      continue;
    }
    positionals.push({ index, value: arg });
  }
  const consumed = new Set(positionals.slice(0, 2).map(({ index }) => index));
  return {
    action: positionals[0]?.value,
    taskDir: positionals[1]?.value,
    step: positionals[2]?.value,
    forwarded: argv.filter((_, index) => !consumed.has(index)),
    targetOverrides,
  };
}

function closeoutCommand(): string {
  const host = harnessHost();
  return host.closeoutCommand ?? `${host.name} checklist closeout`;
}

function stageLearningPackage(
  taskDir: string,
  step: string | undefined,
  learningsWaived: boolean,
  options: ChecklistCommandOptions,
): void {
  if (
    !options.closeout ||
    !['complete', 'no-change'].includes(step ?? '') ||
    learningsWaived ||
    !fs.existsSync(path.join(taskDir, HANDOFF_INPUT))
  ) {
    return;
  }
  try {
    const result = options.closeout(taskDir, ['--json'], 'pipe');
    if (result.status === 0) return;
  } catch {
    // Learning capture cannot change a successful task verdict.
  }
  console.error(
    `Warning: learning capture could not be staged; rerun: ${closeoutCommand()} ${shellQuoteArg(taskDir)}; task verdict is unchanged.`,
  );
}

type SignalView = Partial<Pick<WorkerSignal, 'status' | 'artifactWaivers'>>;

// A signal file; throws when it is missing or unreadable, and each caller
// decides what that means.
function readSignal(signalPath: string): SignalView {
  return JSON.parse(fs.readFileSync(signalPath, 'utf8')) as SignalView;
}

// The signal after a successful mark, when it is complete: whether learnings were waived.
function completedSignal(
  taskDir: string,
  overrides: ChecklistTargetOverrides,
  canCloseout: boolean,
): { learningsWaived: boolean } | null {
  let signal: SignalView;
  try {
    signal = readSignal(
      path.join(taskDir, resolveChecklistTargetWithOverrides(taskDir, overrides).signal),
    );
  } catch (error) {
    // The mark wrote or matched the signal, so this is unexpected. Its verdict
    // stands; only completion staging can't be decided, so say how to finish it.
    const next = canCloseout
      ? `; if the run completed, run: ${closeoutCommand()} ${shellQuoteArg(taskDir)}`
      : '';
    console.error(
      `Warning: the signal could not be read after the mark (${error instanceof Error ? error.message : String(error)})${next}; task verdict is unchanged.`,
    );
    return null;
  }
  if (signal.status !== 'complete') return null;
  return { learningsWaived: signal.artifactWaivers?.learnings === true };
}

function terminalSignalStatus(taskDir: string, overrides: ChecklistTargetOverrides): string | null {
  // A target error is the caller's to report; only a missing or unreadable signal is normal here.
  const target = resolveChecklistTargetWithOverrides(taskDir, overrides);
  let signal: SignalView;
  try {
    signal = readSignal(path.join(taskDir, target.signal));
  } catch {
    // No signal yet (or a half-written one): the task has no terminal verdict to
    // preserve, which is the normal state before the first mark.
    return null;
  }
  return isTerminalWorkerSignalStatus(signal.status) ? (signal.status ?? null) : null;
}

// The exit code when the mark stops here, or null to forward it. On a successful
// verdict (no-change writes `complete` too), a declared deterministic step validates
// its receipt against the current tree, executing only when needed; the signal stays put.
function preserveTerminalSignal(
  taskDir: string,
  step: string | undefined,
  overrides: ChecklistTargetOverrides,
): number | null {
  const stepNumber = numericMarkStep(step);
  if (step !== 'start' && stepNumber === null) return null;

  const status = terminalSignalStatus(taskDir, overrides);
  if (!status) return null;
  // A blocked run resumes through the mark script, which keeps its boxes. A
  // start on a successful verdict is ignored here and never reaches the mark
  // script, so this path already leaves a finished run's signal intact — two
  // tests pin that. The mark script refuses the same case for the direct
  // `./mark` path, which used to fall through and overwrite the signal.
  if (step === 'start' && status === 'blocked') return null;

  if (status === 'complete' && stepNumber !== null) {
    const { checklist, signal } = resolveChecklistTargetWithOverrides(taskDir, overrides);
    try {
      const validated = deterministicChecks.execute(taskDir, checklist, stepNumber);
      // Completion refuses a proof rewritten after its step was marked and asks for
      // the step again. Ignoring that re-mark left run 31e59732 unable to complete
      // without a hand-edited SIGNAL.json; reopening the signal would erase the
      // verdict of a worker that stops here. So the claim is restated in place and
      // only the next `mark complete` publishes a newer terminal signal.
      const contract = readFrozenTerminalContract(taskDir, checklist);
      if (
        claimOlderThanEvidence(taskDir, checklist, stepNumber, contract, signal) &&
        restateClaim(path.join(taskDir, signal), stepNumber)
      ) {
        console.log(
          `signal already terminal: status=complete; re-marked step ${step} over its rewritten proof; mark complete publishes it`,
        );
        return EXIT.ok;
      }
      if (validated) {
        console.log(
          `signal already terminal: status=complete; validated deterministic step ${step} for the current tree`,
        );
        return EXIT.ok;
      }
    } catch (error) {
      console.error(
        `signal already terminal: status=complete; ${error instanceof Error ? error.message : String(error)}`,
      );
      return EXIT.runtime;
    }
  }

  console.log(`signal already terminal: status=${status}; ignoring non-terminal mark ${step}`);
  return EXIT.ok;
}

function numericMarkStep(step: string | undefined): number | null {
  const stepNumber = Number(step);
  return Number.isInteger(stepNumber) && stepNumber >= 1 ? stepNumber : null;
}

// The step's ledger event gains `remarkedAt`, the time completion reads as its claim;
// the verdict, its timestamp and everything else stay as written. False when the
// step has no recorded event.
function restateClaim(signalPath: string, stepNumber: number): boolean {
  const signal: unknown = JSON.parse(fs.readFileSync(signalPath, 'utf8'));
  if (!isPlainObject(signal) || !isPlainObject(signal.checklistTiming)) return false;
  const { events } = signal.checklistTiming;
  if (!Array.isArray(events)) return false;
  const index = events.findIndex(
    (event) => isPlainObject(event) && event.stepNumber === stepNumber,
  );
  if (index === -1) return false;
  events[index] = { ...events[index], remarkedAt: new Date().toISOString() };
  writeSignal(signalPath, signal);
  return true;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// Step N is the box `mark N` ticks: the protocol enumeration, so a gate reads the
// same row the mark writes (skip sections and <details> included).
function stepGatesReady(
  taskDir: string,
  step: string | undefined,
  gates: readonly ChecklistStepGate[],
  parentChecklist?: string,
): boolean {
  const stepNumber = numericMarkStep(step);
  if (stepNumber === null || gates.length === 0) return true;

  const taskPath = parentChecklist
    ? path.join(taskDir, parentChecklist)
    : resolveChecklistPaths(taskDir).taskPath;
  let checklist = '';
  try {
    checklist = fs.readFileSync(taskPath, 'utf8');
  } catch {
    // No checklist file means no step declares a gate; marking is unblocked.
    return true;
  }
  const row = enumerateChecklistCheckboxes(checklist).find(
    (item) => item.stepNumber === stepNumber,
  );
  if (!row) return true;
  return gates.every((gate) => !gate.label.test(row.rawLabel) || gate.ready(taskDir, String(step)));
}

// `sub <id> complete` ticks the unit's parent row, so that row's gates apply.
function subtaskParentGates(
  taskDir: string,
  unitId: string | undefined,
  gates: readonly ChecklistStepGate[],
): number | null {
  try {
    const unit = readSubtaskIndex(taskDir)?.units.find((candidate) => candidate.id === unitId);
    if (
      unit &&
      !stepGatesReady(taskDir, String(unit.parent.stepNumber), gates, unit.parent.checklist)
    ) {
      return EXIT.runtime;
    }
    return null;
  } catch (error) {
    if (!(error instanceof SubtaskRefusal)) throw error;
    console.error(error.message);
    return error.code;
  }
}

export async function handleChecklist(
  argv: string[],
  options: ChecklistCommandOptions = {},
): Promise<number> {
  const host = harnessHost().name;
  const usage = options.closeout
    ? `${host} checklist <mark <task-dir> <step> | closeout <task-dir>> [options]`
    : `${host} checklist mark <task-dir> <step> [options]`;
  const { action, taskDir, step, forwarded, targetOverrides } = parseChecklistArgv(argv);
  if (!taskDir) {
    console.error(`usage: ${usage}`);
    return EXIT.usage;
  }

  const resolvedTaskDir = path.resolve(taskDir);
  if (action === 'closeout' && options.closeout) {
    const result = options.closeout(resolvedTaskDir, forwarded, 'inherit');
    if (result.error) {
      console.error(`${closeoutCommand()}: ${result.error.message}`);
      return EXIT.runtime;
    }
    return result.status ?? EXIT.runtime;
  }
  if (action !== 'mark' || !step) {
    console.error(`usage: ${usage}`);
    return EXIT.usage;
  }
  // An explicit --checklist (or the --signal given with it) that is not a
  // task-local basename is a usage error, as the mark script reports it;
  // refuse before any hook or file read. `sub` never reads the overrides.
  if (targetOverrides.checklist && step !== 'sub') {
    try {
      resolveChecklistTargetWithOverrides(resolvedTaskDir, targetOverrides);
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      return EXIT.usage;
    }
  }
  const preserved = preserveTerminalSignal(resolvedTaskDir, step, targetOverrides);
  if (preserved !== null) return preserved;
  const gates = options.stepGates ?? [];
  if (step === 'sub' && forwarded[2] === 'complete') {
    const refused = subtaskParentGates(resolvedTaskDir, forwarded[1], gates);
    if (refused !== null) return refused;
  }
  if (!stepGatesReady(resolvedTaskDir, step, gates, targetOverrides.checklist)) return EXIT.runtime;
  if (step === 'complete') options.beforeComplete?.(resolvedTaskDir);

  const result = spawnSync(process.execPath, [MARK_SCRIPT, resolvedTaskDir, ...forwarded], {
    stdio: 'inherit',
    env: markCallerEnv(),
  });
  if (result.error) {
    console.error(`${host} checklist mark: ${result.error.message}`);
    return EXIT.runtime;
  }
  const status = result.status ?? EXIT.runtime;
  if (status === EXIT.ok) {
    // `mark N` on the completion row runs `mark complete` itself (agent-runtime), so
    // the step typed here doesn't say whether the run completed; the signal does.
    // A numbered mark on an already-terminal signal never gets here
    // (preserveTerminalSignal), so a complete signal now means this mark completed it.
    const completion =
      numericMarkStep(step) === null
        ? null
        : completedSignal(resolvedTaskDir, targetOverrides, Boolean(options.closeout));
    if (completion) options.beforeComplete?.(resolvedTaskDir);
    stageLearningPackage(
      resolvedTaskDir,
      completion ? 'complete' : step,
      // The row's own flags reached that `mark complete`; its signal records the waiver.
      completion ? completion.learningsWaived : forwarded.includes('--skip-learnings'),
      options,
    );
  }
  return status;
}
