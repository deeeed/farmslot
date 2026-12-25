import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import {
  isRecord,
  type RecipeConformanceIdentity,
  type RecipeConformanceSource,
} from '@farmslot/protocol';
import { currentFarmPaths } from '@farmslot/protocol/node/farm-paths';

import {
  ensureTaskPinStore,
  removeTaskPinTreeSync,
  retainTaskInput,
  taskInputDigest,
  taskInputDigests,
  taskInstallationDigests,
} from './pin.js';
import { PIN_RECORD, readPinRecord } from './pin-record.js';

export type TaskRecipeBindingIdentity = Pick<
  RecipeConformanceIdentity,
  | 'project'
  | 'app'
  | 'domain'
  | 'adapter'
  | 'target'
  | 'provider'
  | 'implementation'
  | 'libraries'
  | 'configuration'
>;

export interface TaskRetainedInput {
  source: string;
  path: string;
  sha256: string;
}

export interface TaskExecutionProvenance {
  schemaVersion: 1;
  pin: string;
  package: { name: string; version: string };
  source: { kind: string; packageRoot: string };
  resolvedExecutable: string;
  entrySha256: string;
  packageTreeSha256: string;
  recordedAt: string;
  bindingIdentity: TaskRecipeBindingIdentity | null;
  retainedInputs: TaskRetainedInput[];
}

export interface TaskExecutionInput {
  executable: string;
  packageRoot: string;
  distributionRoot: string;
  bindingIdentity: TaskRecipeBindingIdentity | null;
  /** All executable provider/library inputs and selected configuration bytes. */
  inputs: readonly string[];
  /** Selected provider workspaces whose manifest-declared installed dependencies are retained. */
  dependencyRoots?: readonly string[];
  /** Scripted fixtures keep installed CLI/configuration inputs for the entire stack lifetime. */
  reuseInstalledInputs?: boolean;
  /** Configured task/artifact/runtime outputs are never retained as tooling inputs. */
  excludedRoots?: readonly string[];
  /** Host selection data. Its bytes are retained and verified with the tooling. */
  selectedConfiguration?: string;
  /**
   * Rebinds the selection to the retained copies once they exist, so the task reads its
   * pinned bytes instead of a shared checkout that can move during the run. `copy` gives a
   * retained source's copy: `staged` to read now, `pinned` to record.
   */
  pinSelection?: (copy: (source: string) => RetainedCopy | undefined) => PinnedSelection;
}

export interface RetainedCopy {
  staged: string;
  pinned: string;
}

export interface PinnedSelection {
  bindingIdentity: TaskRecipeBindingIdentity | null;
  selectedConfiguration?: string;
}

/** Where a retained source, or a file under it, lives in the pin. */
export function retainedPathFor(
  inputs: readonly TaskRetainedInput[],
  source: string,
): string | undefined {
  const entry =
    inputs.find((candidate) => candidate.source === source) ??
    inputs.find((candidate) => within(candidate.source, source));
  return entry ? path.join(entry.path, path.relative(entry.source, source)) : undefined;
}

/** The source a retained copy, or a file under it, was taken from. */
export function retainedSourceFor(
  inputs: readonly TaskRetainedInput[],
  copy: string,
): string | undefined {
  const entry = inputs.find(
    (candidate) => candidate.source !== candidate.path && within(candidate.path, copy),
  );
  return entry ? path.join(entry.source, path.relative(entry.path, copy)) : undefined;
}

/** The selection a task records: rebound to its retained copies when the host asks for it. */
function pinnedSelection(
  input: TaskExecutionInput,
  retainedInputs: readonly TaskRetainedInput[],
  stagedPath: (pinned: string) => string,
): PinnedSelection {
  if (!input.pinSelection)
    return {
      bindingIdentity: input.bindingIdentity,
      ...(input.selectedConfiguration !== undefined
        ? { selectedConfiguration: input.selectedConfiguration }
        : {}),
    };
  return input.pinSelection((source) => {
    const real = fs.existsSync(source) ? fs.realpathSync(source) : path.resolve(source);
    const pinned = retainedPathFor(retainedInputs, real);
    return pinned ? { staged: stagedPath(pinned), pinned } : undefined;
  });
}

export class TaskProvenanceError extends Error {
  readonly exitCode = 5;

  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'TaskProvenanceError';
  }
}

/**
 * Run retention released this task's pin with its run (ADR-039 Amendment 12). Its recorded
 * tooling is gone, so the task never falls back to the current CLI: a fresh task pins anew.
 */
export function taskPinReleasedError(pin: string, runId?: string): TaskProvenanceError {
  return new TaskProvenanceError('TASK_PIN_RELEASED', taskPinReleasedMessage(pin, runId));
}

/** Shared with the worker launch preflight, which ships its own copy (a test keeps them equal). */
export function taskPinReleasedMessage(pin: string, runId?: string): string {
  return `${runId ? `Run ${runId}: this` : 'This'} task's installation pin ${pin} is missing: run retention released it after its run settled, or it was removed. Its recorded tooling no longer exists, so the task cannot run again. Author a fresh task; a new run pins the current tooling.`;
}

const receiptFile = 'artifacts/harness-provenance.json';
const within = (root: string, file: string): boolean =>
  file === root || file.startsWith(`${root}${path.sep}`);
/** The entry itself lives in the pin, not only what a link there or here points to. */
const isPinEntry = (pin: string, file: string): boolean =>
  within(pin, fs.realpathSync(path.dirname(file)));
const pinPaths = new WeakMap<TaskExecutionInput, Map<string, string>>();
// The shared machine home expands `~`; a raw FARMSLOT_HOME would resolve
// against the task checkout and retain the tooling inside the product source.
const taskPinRoot = (): string => currentFarmPaths('node').state.taskPins;
/** Producer-owned pin identity, allocated before rendering but written only after validation. */
export function taskExecutionPin(taskDir: string, input: TaskExecutionInput): string {
  let paths = pinPaths.get(input);
  if (!paths) {
    paths = new Map();
    pinPaths.set(input, paths);
  }
  const key = path.resolve(taskDir);
  let pin = paths.get(key);
  if (!pin) {
    pin = path.join(taskPinRoot(), randomUUID().replaceAll('-', ''));
    paths.set(key, pin);
  }
  return pin;
}

const sha256 = (file: string): string =>
  createHash('sha256').update(fs.readFileSync(file)).digest('hex');

function isRetainedInput(value: unknown): value is TaskRetainedInput {
  return (
    isRecord(value) &&
    typeof value.source === 'string' &&
    typeof value.path === 'string' &&
    typeof value.sha256 === 'string'
  );
}

function isSource(value: unknown): value is RecipeConformanceSource {
  return (
    isRecord(value) &&
    (value.head === null || typeof value.head === 'string') &&
    typeof value.status === 'string' &&
    typeof value.sourceFingerprint === 'string' &&
    (value.dirtyDigest === undefined ||
      value.dirtyDigest === null ||
      typeof value.dirtyDigest === 'string')
  );
}

function isBindingIdentity(value: unknown): value is TaskRecipeBindingIdentity | null {
  if (value === null) return true;
  return (
    isRecord(value) &&
    typeof value.project === 'string' &&
    typeof value.adapter === 'string' &&
    typeof value.target === 'string' &&
    (value.app === null || typeof value.app === 'string') &&
    (value.domain === null || typeof value.domain === 'string') &&
    isSource(value.provider) &&
    (value.implementation === undefined ||
      (Array.isArray(value.implementation) &&
        value.implementation.every(
          (entry) => isRecord(entry) && typeof entry.name === 'string' && isSource(entry),
        ))) &&
    Array.isArray(value.libraries) &&
    value.libraries.every(
      (entry) =>
        isRecord(entry) &&
        typeof entry.name === 'string' &&
        (entry.path === undefined || typeof entry.path === 'string') &&
        isSource(entry),
    ) &&
    Array.isArray(value.configuration) &&
    value.configuration.every(
      (entry) =>
        isRecord(entry) &&
        typeof entry.path === 'string' &&
        typeof entry.sourceFingerprint === 'string',
    )
  );
}

function isReceipt(value: unknown): value is TaskExecutionProvenance {
  return (
    isRecord(value) &&
    value.schemaVersion === 1 &&
    typeof value.pin === 'string' &&
    isRecord(value.package) &&
    typeof value.package.name === 'string' &&
    typeof value.package.version === 'string' &&
    isRecord(value.source) &&
    typeof value.source.kind === 'string' &&
    typeof value.source.packageRoot === 'string' &&
    typeof value.resolvedExecutable === 'string' &&
    typeof value.entrySha256 === 'string' &&
    typeof value.packageTreeSha256 === 'string' &&
    typeof value.recordedAt === 'string' &&
    isBindingIdentity(value.bindingIdentity) &&
    Array.isArray(value.retainedInputs) &&
    value.retainedInputs.length > 0 &&
    value.retainedInputs.every(isRetainedInput)
  );
}

/**
 * Verify through the trusted installed runtime before invoking the recorded executable. Every
 * retained byte is read, unless `reuseContentCheck` finds the pin unchanged since such a check.
 */
export function verifyTaskExecutionProvenance(
  taskDir: string,
  expectedBindingIdentity: TaskRecipeBindingIdentity | null,
  context: { runId?: string; reuseContentCheck?: boolean } = {},
): TaskExecutionProvenance {
  const value: unknown = JSON.parse(fs.readFileSync(path.join(taskDir, receiptFile), 'utf8'));
  if (isRecord(value) && !('bindingIdentity' in value)) {
    throw new TaskProvenanceError(
      'TASK_PROVENANCE_LEGACY',
      'This task retains a legacy receipt. Use its original pinned marker.',
    );
  }
  if (!isReceipt(value))
    throw new TaskProvenanceError(
      'TASK_PROVENANCE_INVALID',
      'The task execution receipt is invalid.',
    );
  const taskRoot = fs.realpathSync(taskDir);
  const storeRoot = fs.realpathSync(taskPinRoot());
  if (storeRoot === taskRoot || storeRoot.startsWith(`${taskRoot}${path.sep}`))
    throw new TaskProvenanceError(
      'TASK_PROVENANCE_INVALID',
      'The installation pin store must be outside the task.',
    );
  // Containment first: only a pin inside the store can have been released by its retention.
  const pinParent = path.dirname(path.resolve(value.pin));
  if (pinParent !== path.resolve(taskPinRoot()) && pinParent !== storeRoot)
    throw new TaskProvenanceError(
      'TASK_PROVENANCE_INVALID',
      'The task pin is outside the configured installation store.',
    );
  if (!fs.existsSync(value.pin)) throw taskPinReleasedError(value.pin, context.runId);
  const pin = fs.realpathSync(value.pin);
  if (path.dirname(pin) !== fs.realpathSync(taskPinRoot()))
    throw new TaskProvenanceError(
      'TASK_PROVENANCE_INVALID',
      'The task pin is outside the configured installation store.',
    );
  const authority: unknown = JSON.parse(fs.readFileSync(path.join(pin, 'provenance.json'), 'utf8'));
  if (
    isRecord(authority) &&
    typeof authority.taskDir === 'string' &&
    authority.taskDir !== fs.realpathSync(taskDir)
  )
    throw new TaskProvenanceError(
      'TASK_PROVENANCE_RELOCATED',
      'This receipt belongs to another task directory. Keep the original task and pin; author a fresh task for a new allocation. Never remove the receipt or copy foreign pinned commands.',
    );

  if (
    !isRecord(authority) ||
    typeof authority.taskDir !== 'string' ||
    !isDeepStrictEqual(authority.receipt, value)
  ) {
    throw new TaskProvenanceError(
      'TASK_PROVENANCE_INVALID',
      'The task receipt differs from its producer-owned installation pin.',
    );
  }
  const inputsRoot = fs.realpathSync(path.join(taskDir, 'inputs'));
  const distribution = fs.realpathSync(value.retainedInputs[0]!.path);
  if (
    value.package.name !== '@farmslot/cli' ||
    !['task-retained', 'scripted-installed'].includes(value.source.kind) ||
    distribution !== fs.realpathSync(path.join(pin, 'cli')) ||
    !within(distribution, fs.realpathSync(value.source.packageRoot)) ||
    !within(distribution, fs.realpathSync(value.resolvedExecutable))
  ) {
    throw new TaskProvenanceError(
      'TASK_PROVENANCE_INVALID',
      'The task must retain its Farmslot CLI installation.',
    );
  }
  if (!isDeepStrictEqual(value.bindingIdentity, expectedBindingIdentity)) {
    throw new TaskProvenanceError(
      'TASK_BINDING_CHANGED',
      'The selected tooling binding differs from the task binding.',
    );
  }
  const installed = value.source.kind === 'scripted-installed';
  if (
    installed &&
    (process.env.FARMSLOT_ENABLE_SCRIPTED_SCENARIOS !== '1' ||
      distribution !== fs.realpathSync(value.retainedInputs[0]!.source))
  )
    throw new TaskProvenanceError(
      'TASK_PROVENANCE_INVALID',
      'Scripted installation reuse is unavailable.',
    );
  for (const input of value.retainedInputs) {
    if (
      !(installed && (input === value.retainedInputs[0] || input.path === input.source)) &&
      !within(inputsRoot, fs.realpathSync(input.path)) &&
      !within(pin, fs.realpathSync(input.path))
    )
      throw new TaskProvenanceError(
        'TASK_PROVENANCE_INVALID',
        'A retained task input escapes its task directory.',
      );
  }
  // A scripted task links its installation, whose files are outside the pin and its record.
  const record = context.reuseContentCheck && !installed ? readPinRecord(pin) : undefined;
  const packageTree = {
    path: installed ? fs.realpathSync(value.source.packageRoot) : value.source.packageRoot,
    sha256: value.packageTreeSha256,
  };
  const trees = [
    ...value.retainedInputs.map(({ path: input, sha256: digest }, index) => ({
      path: installed && index === 0 ? distribution : input,
      sha256: digest,
    })),
    packageTree,
  ].filter((tree) => !(record?.unchanged && isPinEntry(pin, tree.path)));
  const digests = (installed ? taskInstallationDigests : taskInputDigests)(
    trees.map((tree) => tree.path),
  );
  const changed = trees.find((tree, index) => digests[index] !== tree.sha256);
  if (changed && changed !== packageTree)
    throw new TaskProvenanceError(
      'TASK_INPUT_CHANGED',
      `Retained task input changed: ${changed.path}`,
    );
  const manifest: unknown = JSON.parse(
    fs.readFileSync(path.join(value.source.packageRoot, 'package.json'), 'utf8'),
  );
  if (
    !isRecord(manifest) ||
    manifest.name !== value.package.name ||
    manifest.version !== value.package.version ||
    sha256(value.resolvedExecutable) !== value.entrySha256 ||
    changed
  ) {
    throw new TaskProvenanceError(
      'TASK_EXECUTABLE_CHANGED',
      'The retained task executable or its package changed.',
    );
  }
  record?.save();
  return value;
}

/** Called by the task producer after selection and before it emits a marker. */
export function retainTaskExecution(
  taskDir: string,
  input: TaskExecutionInput,
  additionalInputs: readonly string[] = [],
  context: { runId?: string } = {},
): TaskExecutionProvenance {
  const receiptPath = path.join(taskDir, receiptFile);
  if (fs.existsSync(receiptPath)) {
    // Verify the recorded pin before reading its copies, then require the selection the
    // first run recorded: the same one, pinned the same way.
    const recorded: unknown = JSON.parse(fs.readFileSync(receiptPath, 'utf8'));
    const receipt = verifyTaskExecutionProvenance(
      taskDir,
      isRecord(recorded) && isBindingIdentity(recorded.bindingIdentity)
        ? recorded.bindingIdentity
        : null,
      context,
    );
    const expected = pinnedSelection(input, receipt.retainedInputs, (pinned) => pinned);
    if (!isDeepStrictEqual(receipt.bindingIdentity, expected.bindingIdentity))
      throw new TaskProvenanceError(
        'TASK_BINDING_CHANGED',
        'The selected tooling binding differs from the task binding.',
      );
    return receipt;
  }
  return writeTaskExecution(taskDir, input, additionalInputs);
}

/** Only migration-owned checklist/contract additions accompany a repin. */
export interface TaskRepinDocuments {
  checklist: string;
  terminalContract: string;
}

function installRepinDocuments(taskDir: string, pin: string, documents: TaskRepinDocuments): void {
  // Contract first: an interruption must never leave a declaration without its command.
  const files = {
    'inputs/worker-terminal-contract.json': documents.terminalContract,
    'CHECKLIST.md': documents.checklist,
  };
  for (const [relative, bytes] of Object.entries(files)) {
    const file = path.join(taskDir, relative);
    const staged = stagedRepinFile(file, pin);
    fs.writeFileSync(staged, bytes);
    fs.renameSync(staged, file);
  }
}

/**
 * ADR-068 Amendment 8: an explicit repin after the task's own checkout changed its
 * provider. The caller verified `previous`. A new pin retains the current selection
 * and replaces the task's selection and receipt; the previous pin keeps the original
 * receipt and retires with the task. Tooling retained from the checkout must differ
 * from the previous pin's bytes, or the repin refuses before the new pin exists.
 */
export function repinTaskExecution(
  taskDir: string,
  input: TaskExecutionInput,
  previous: TaskExecutionProvenance,
  checkoutRoot: string,
  documents?: TaskRepinDocuments,
): TaskExecutionProvenance {
  // Producer additions, such as a template root outside the pack, are retained again.
  const inputsRoot = path.join(previous.pin, 'inputs');
  const carried = previous.retainedInputs
    .filter((entry) => path.dirname(path.dirname(entry.path)) === inputsRoot)
    .map((entry) => entry.source)
    .filter((source) => fs.existsSync(source));
  return writeTaskExecution(taskDir, input, carried, { previous, checkoutRoot, documents });
}

function writeTaskExecution(
  taskDir: string,
  input: TaskExecutionInput,
  additionalInputs: readonly string[],
  repin?: {
    previous: TaskExecutionProvenance;
    checkoutRoot: string;
    documents?: TaskRepinDocuments;
  },
): TaskExecutionProvenance {
  const previousPin = repin?.previous.pin;
  const distribution = fs.realpathSync(input.distributionRoot);
  const packageRoot = fs.realpathSync(input.packageRoot);
  const executable = fs.realpathSync(input.executable);
  for (const selected of [packageRoot, executable]) {
    const relative = path.relative(distribution, selected);
    if (relative.startsWith(`..${path.sep}`) || relative === '..' || path.isAbsolute(relative)) {
      throw new TaskProvenanceError(
        'TASK_INSTALL_UNSUPPORTED',
        'The CLI must belong to its selected installed distribution.',
      );
    }
  }
  const pin = taskExecutionPin(taskDir, input);
  const store = taskPinRoot();
  if (store === path.resolve(taskDir) || store.startsWith(`${path.resolve(taskDir)}${path.sep}`))
    throw new TaskProvenanceError(
      'TASK_PROVENANCE_INVALID',
      'The installation pin store must be outside the task.',
    );
  ensureTaskPinStore(store);
  const staging = fs.mkdtempSync(path.join(store, '.staging-'));
  const selection = path.resolve(taskDir, 'inputs/recipe-binding.json');
  const receiptPath = path.join(taskDir, receiptFile);
  // A repin stages its replacement selection and receipt until the new pin exists.
  const staged = (file: string): string => (previousPin ? stagedRepinFile(file, pin) : file);
  let swapped = false;
  try {
    const installed = input.reuseInstalledInputs === true;
    if (installed && process.env.FARMSLOT_ENABLE_SCRIPTED_SCENARIOS !== '1')
      throw new TaskProvenanceError(
        'TASK_INSTALL_UNSUPPORTED',
        'Scripted installation reuse is disabled.',
      );
    const cli = installed
      ? {
          source: distribution,
          path: path.join(staging, 'cli'),
          sha256: taskInstallationDigests([distribution])[0]!,
        }
      : retainTaskInput(distribution, path.join(staging, 'cli'), [
          path.resolve(taskDir),
          store,
          ...(input.excludedRoots ?? []),
        ]);
    if (installed) fs.symlinkSync(distribution, cli.path, 'dir');
    const retainedInputs: TaskRetainedInput[] = [{ ...cli, path: path.join(pin, 'cli') }];
    for (const source of [
      ...new Set([...input.inputs, ...additionalInputs].map((file) => fs.realpathSync(file))),
    ]) {
      const covered = retainedPathFor(retainedInputs, source);
      if (covered) {
        const retained = path.join(staging, path.relative(pin, covered));
        if (!fs.existsSync(retained))
          throw new Error(`Selected task input was excluded from its tooling workspace: ${source}`);
        continue;
      }
      if (installed) {
        retainedInputs.push({
          source,
          path: source,
          sha256: taskInstallationDigests([source])[0]!,
        });
        continue;
      }
      const relative = path.join('inputs', String(retainedInputs.length), path.basename(source));
      const dependencies: TaskRetainedInput[] = [];
      const copied = retainTaskInput(
        source,
        path.join(staging, relative),
        [path.resolve(taskDir), store, ...(input.excludedRoots ?? [])],
        {
          dependencies: input.dependencyRoots?.some((root) => fs.realpathSync(root) === source),
          onDependency: (entry) => dependencies.push(entry),
        },
      );
      for (const entry of dependencies)
        retainedInputs.push({ ...entry, path: path.join(pin, path.relative(staging, entry.path)) });
      retainedInputs.push({ ...copied, path: path.join(pin, relative) });
    }
    const selected = pinnedSelection(input, retainedInputs, (pinned) =>
      path.join(staging, path.relative(pin, pinned)),
    );
    fs.mkdirSync(path.join(taskDir, 'inputs'), { recursive: true });
    if (selected.selectedConfiguration !== undefined) {
      fs.writeFileSync(staged(selection), selected.selectedConfiguration, { flag: 'wx' });
      retainedInputs.push({
        source: selection,
        path: selection,
        sha256: taskInputDigest(staged(selection)),
      });
    }
    const retainedPackage = path.join(pin, 'cli', path.relative(distribution, packageRoot));
    const retainedExecutable = path.join(pin, 'cli', path.relative(distribution, executable));
    const copiedPackage = path.join(staging, 'cli', path.relative(distribution, packageRoot));
    const copiedExecutable = path.join(staging, 'cli', path.relative(distribution, executable));
    const manifest: unknown = JSON.parse(
      fs.readFileSync(path.join(copiedPackage, 'package.json'), 'utf8'),
    );
    if (
      !isRecord(manifest) ||
      manifest.name !== '@farmslot/cli' ||
      typeof manifest.version !== 'string'
    )
      throw new TaskProvenanceError(
        'TASK_INSTALL_UNSUPPORTED',
        'The selected CLI has no package identity.',
      );
    const receipt: TaskExecutionProvenance = {
      schemaVersion: 1,
      pin,
      package: { name: manifest.name, version: manifest.version },
      source: {
        kind: installed ? 'scripted-installed' : 'task-retained',
        packageRoot: retainedPackage,
      },
      resolvedExecutable: retainedExecutable,
      entrySha256: sha256(copiedExecutable),
      packageTreeSha256: installed
        ? taskInstallationDigests([fs.realpathSync(copiedPackage)])[0]!
        : taskInputDigest(copiedPackage),
      recordedAt: new Date().toISOString(),
      bindingIdentity: selected.bindingIdentity,
      retainedInputs,
    };
    if (repin) {
      // Retained digests are path-independent, so equal bytes mean an unchanged checkout.
      const checkout = fs.realpathSync(repin.checkoutRoot);
      const task = fs.realpathSync(taskDir);
      const checkoutTooling = (inputs: readonly TaskRetainedInput[]) =>
        JSON.stringify(
          inputs
            .filter((entry) => within(checkout, entry.source) && !within(task, entry.source))
            .map((entry) => [entry.source, entry.sha256])
            .sort(),
        );
      if (checkoutTooling(retainedInputs) === checkoutTooling(repin.previous.retainedInputs))
        throw new TaskProvenanceError(
          'TASK_REPIN_UNCHANGED',
          'The task checkout has not changed its retained tooling.',
        );
    }
    fs.writeFileSync(
      path.join(staging, 'provenance.json'),
      JSON.stringify({
        taskDir: fs.realpathSync(taskDir),
        receipt,
        ...(previousPin ? { previousPin } : {}),
        ...(repin?.documents ? { documents: repin.documents } : {}),
      }) + '\n',
      { mode: 0o444, flag: 'wx' },
    );
    fs.writeFileSync(path.join(staging, PIN_RECORD), '', { mode: 0o600, flag: 'wx' });
    fs.renameSync(staging, pin);
    fs.mkdirSync(path.join(taskDir, 'artifacts'), { recursive: true });
    fs.writeFileSync(staged(receiptPath), JSON.stringify(receipt, null, 2) + '\n', {
      flag: 'wx',
    });
    if (previousPin) {
      // The receipt names its pin, so an interrupted swap can be finished by resumeTaskRepin.
      fs.renameSync(staged(receiptPath), receiptPath);
      swapped = true;
      if (repin?.documents) installRepinDocuments(taskDir, pin, repin.documents);
      if (selected.selectedConfiguration !== undefined) fs.renameSync(staged(selection), selection);
    }
    return receipt;
  } finally {
    removeTaskPinTreeSync(staging);
    if (previousPin) {
      fs.rmSync(staged(receiptPath), { force: true });
      if (!swapped) fs.rmSync(staged(selection), { force: true });
    }
  }
}

const stagedRepinFile = (file: string, pin: string): string => `${file}.${path.basename(pin)}`;

/**
 * Finish a repin stopped after its receipt swap by installing the selection its new pin
 * staged. Returns the previous and current receipts, or null when no repin is pending.
 */
export function completeInterruptedRepin(
  taskDir: string,
): { previous: TaskExecutionProvenance; receipt: TaskExecutionProvenance } | null {
  const receipt: unknown = JSON.parse(fs.readFileSync(path.join(taskDir, receiptFile), 'utf8'));
  if (!isReceipt(receipt)) return null;
  const selection = path.resolve(taskDir, 'inputs/recipe-binding.json');
  const staged = stagedRepinFile(selection, receipt.pin);
  if (!fs.existsSync(staged)) return null;
  const authority = (pin: string): unknown =>
    JSON.parse(fs.readFileSync(path.join(pin, 'provenance.json'), 'utf8'));
  const current = authority(receipt.pin);
  const previous =
    isRecord(current) && typeof current.previousPin === 'string'
      ? authority(current.previousPin)
      : undefined;
  if (!isRecord(previous) || !isReceipt(previous.receipt)) return null;
  if (isRecord(current) && current.documents !== undefined) {
    const documents = current.documents;
    if (
      !isRecord(documents) ||
      typeof documents.checklist !== 'string' ||
      typeof documents.terminalContract !== 'string'
    )
      throw new TaskProvenanceError(
        'TASK_PROVENANCE_INVALID',
        'Invalid repin migration documents.',
      );
    installRepinDocuments(taskDir, receipt.pin, {
      checklist: documents.checklist,
      terminalContract: documents.terminalContract,
    });
  }
  fs.renameSync(staged, selection);
  return { previous: previous.receipt, receipt };
}
