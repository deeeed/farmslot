#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { materializeReviewCoverage } = require('./review-coverage.cjs');
const { admitReviewMark, markCallerEnv } = require('./review-row-marks.cjs');
const { validateEvidenceManifest, evidenceManifestArtifacts } = require('./evidence-manifest.cjs');
const {
  expandedArtifactsForCommand,
  isProofMeasurementContract,
  isProofMeasurementTask,
  resolveWorkerTerminalContract,
  resolveWorkerTerminalArtifactPath,
  shouldAssertRecipeAttemptSelected,
  shouldEnforceRecipeContract,
  deterministicChecks,
} = require('./worker-terminal-contract.cjs');
const {
  parseTaskDirMarkArgs,
  terminalContractInputForChecklist,
} = require('./checklist-target.cjs');
const proofArtifacts = require('./proof-artifacts.cjs');
const checklistOrder = require('./checklist-order.cjs');
const {
  assertChecklistComplete,
  atomicWrite,
  checklistFullyChecked,
  markStepInLines,
  parseChecklist,
  pickSignalPassthrough,
  operatorWaitHistory,
  readJson,
  signalContentUnchanged,
  writeSignal,
} = require('./mark-io.cjs');
const {
  AcceptanceRefusal,
  pendingInitialAcceptanceDerivation,
  requireHandoffAcceptanceCriteria,
} = require('./acceptance-ledger.cjs');
const {
  completingParentSignal,
  openSubtaskRefusal,
  openSubtaskUnits,
  runSubtaskCommand,
} = require('./subtask-unit.cjs');

const START_COMMANDS = new Set(['start']);
const OPERATOR_COMMANDS = new Set(['wait', 'resume']);
const TERMINAL_COMMANDS = new Set(['complete', 'no-change', 'blocked']);
const NO_CHANGE_REPORT = path.join('artifacts', 'no-change-report.md');
const LEARNINGS_ARTIFACT = path.join('artifacts', 'learnings.md');
const ARTIFACT_CONTRACT_SCRIPT = path.resolve(__dirname, 'check-task-artifact-contract.mjs');
const LEARNINGS_CHECK_SCRIPT = path.resolve(__dirname, 'learnings-check.mjs');

const FLOW_REPORT_ARTIFACTS = {
  qa: ['report.html', 'qa-report.md', 'report.md'],
  'fix-bug': ['pr-description.md', 'report.md'],
  'review-pr': ['review.md', 'report.md'],
  dev: ['pr-description.md', 'report.md'],
  'pr-complete': ['comments-report.md', 'report.md'],
  'update-branch': ['branch-update-report.md', 'report.md'],
  'ci-fix': ['report.md'],
  review: ['review-feedback.md', 'report.md'],
  'review-fix': ['report.md'],
};
const FALLBACK_REPORT_ARTIFACTS = [
  'report.md',
  'review.md',
  'comments-report.md',
  'branch-update-report.md',
];

const usageLine =
  'usage: mark <task-dir> [--checklist FILE.md] [--signal FILE.json] <step> [options]';

function printHelp() {
  console.log(
    [
      usageLine,
      '',
      'Task-dir mode: farmslot-agent mark <task-dir> <step> — marks CHECKLIST.md (or TASK.md) unless checklist-target.json, written by a role switch, points elsewhere.',
      'Override: farmslot-agent mark <task-dir> --checklist REVIEW.md <step> — optional --signal; signal defaults from checklist name.',
      'Bootstrap: ./mark start — role-owned signal with status running (no checklist box).',
      'Progress: ./mark 1, ./mark 2, ... — checks the box and appends checklistTiming.',
      '  Steps are claimed in order: ./mark N is refused while an earlier step is unchecked.',
      '  A step whose title carries [OPTIONAL: <when>] can be skipped with ./mark N --skip "<reason>";',
      '  the reason is recorded in the ledger. Any other step must be done.',
      '  ./mark N --reason "<what you found>" records a note on a step you did do — a judgement call',
      '  worth keeping, such as an exit-early step whose check found the bug still reproduces. The step',
      '  stays done; only --skip waives one, and the two cannot be given together.',
      'Existing evidence manifests are validated before progress or success marks, with field errors on refusal.',
      'Operator: ./mark wait --who "name" --reason "..."; ./mark resume clears the wait without marking a row.',
      'Child units: ./mark sub start <id> --step N --from <path|inline:text>, then ./mark sub <id> <rows> | complete [--report PATH] [--mark-last | --rows <rows>] | blocked --reason "..." | status.',
      '  <rows> is one token: n, or a comma list of n and a-b (2,4-6); one call marks them all.',
      '  While a child owns step N, ./mark N is refused; the child complete ticks it. Run ./mark sub --help for the child verbs.',
      'Terminal:',
      '  ./mark complete [--mark-last] [--no-review] [--skip-learnings] [--skip-checklist]',
      '  ./mark no-change --reason "..." [--already-fixed] [--mark-last] [--skip-learnings] [--skip-checklist]',
      '  ./mark blocked --reason "..." [--mark-last]',
      'Terminal success paths require the flow contract artifacts: contribution flows need non-empty artifacts/learnings.md plus a flow outcome artifact (complete) or no-change-report (no-change); reviewer flows (review, review-fix) need their feedback/report artifact instead of learnings.',
      'PR flows (dev, fix-bug): write artifacts/pr-description.md. Other flows: review.md, review-feedback.md, branch-update-report.md, report.md, etc.',
      'With --mark-last, every checklist box must be [x] unless --skip-checklist. complete also runs check-task-artifact-contract.mjs.',
      'Do not write SIGNAL.json by hand or with echo.',
    ].join('\n'),
  );
}

function usage() {
  console.error(usageLine);
  console.error('run ./mark --help for details');
  process.exit(2);
}

function isMarkStepToken(token) {
  if (token === '--help' || token === '-h') return true;
  const lower = String(token).toLowerCase();
  if (START_COMMANDS.has(lower) || OPERATOR_COMMANDS.has(lower) || TERMINAL_COMMANDS.has(lower))
    return true;
  const stepNumber = Number(token);
  return Number.isInteger(stepNumber) && stepNumber >= 1;
}

function resolveMarkInvocation(rawArgs) {
  if (rawArgs.length === 0) usage();
  const first = rawArgs[0];
  if (first === '--help' || first === '-h') {
    printHelp();
    process.exit(0);
  }

  const firstPath = path.resolve(first);
  const firstIsDir = fs.existsSync(firstPath) && fs.statSync(firstPath).isDirectory();
  if (firstIsDir) {
    // Child-unit verbs own their own argument grammar (`sub start <id> …`), so
    // they are routed before the parent step parser sees a non-step token.
    if (rawArgs[1] === 'sub') {
      process.exit(runSubtaskCommand(firstPath, rawArgs.slice(2)));
    }
    const parsed = parseTaskDirMarkArgs(firstPath, rawArgs.slice(1), {
      isMarkStepToken,
      usage,
    });
    if (parsed.help) {
      printHelp();
      process.exit(0);
    }
    return parsed;
  }

  usage();
}

const args = process.argv.slice(2);
const { taskPath, signalPath, stepRaw, rest } = resolveMarkInvocation(args);

const opts = {};
for (let i = 0; i < rest.length; i += 1) {
  const key = rest[i];
  if (
    key === '--mark-last' ||
    key === '--already-fixed' ||
    key === '--no-review' ||
    key === '--skip-learnings' ||
    key === '--skip-checklist'
  ) {
    opts[key.slice(2)] = true;
    continue;
  }
  const value = rest[i + 1];
  if (!key?.startsWith('--') || value === undefined) usage();
  opts[key.slice(2)] = value;
  i += 1;
}

/**
 * `--skip "<reason>"`: the worker's statement that a step the template declared
 * optional does not apply to this run. Null when not skipping.
 */
const skipReason = typeof opts.skip === 'string' && opts.skip.trim() ? opts.skip.trim() : null;
if (opts.skip !== undefined && skipReason === null) {
  console.error('--skip needs a reason: ./mark N --skip "<why this step does not apply>"');
  process.exit(2);
}

const stepToken = String(stepRaw).toLowerCase();
const isStartCommand = START_COMMANDS.has(stepToken);
const isOperatorCommand = OPERATOR_COMMANDS.has(stepToken);
const terminalCommand = TERMINAL_COMMANDS.has(stepToken) ? stepToken : null;
let stepNumber = null;
if (!isStartCommand && !isOperatorCommand && !terminalCommand) {
  stepNumber = Number(stepRaw);
  if (!Number.isInteger(stepNumber) || stepNumber < 1) usage();
}

if (isStartCommand && Object.keys(opts).length > 0) usage();
if (stepToken === 'resume' && Object.keys(opts).length > 0) usage();
if (skipReason !== null && stepNumber === null) {
  console.error('--skip applies to a numbered step: ./mark N --skip "<reason>"');
  process.exit(2);
}

/**
 * `--reason "<text>"` on a numbered step: a note on the mark, not a skip. The
 * step was done, and this records the judgement behind it — an exit-early step
 * whose check found the bug still reproduces is done by recording that. The
 * terminal and wait commands keep their own `--reason`, which is their
 * disposition rather than a note on a row.
 */
let noteReason = null;
if (stepNumber !== null && opts.reason !== undefined) {
  if (skipReason !== null) {
    console.error(
      '--reason and --skip cannot both be given: a skip already records its reason. ' +
        'Use --skip "<why it does not apply>" to waive the step, or --reason "<what you found>" to note how you did it.',
    );
    process.exit(2);
  }
  noteReason = typeof opts.reason === 'string' ? opts.reason.trim() : '';
  if (!noteReason || noteReason.length > 2048) {
    console.error('--reason needs text (1-2048 characters): ./mark N --reason "<what you found>"');
    process.exit(2);
  }
}
if (stepToken === 'wait') {
  if (
    Object.keys(opts).some((key) => !['who', 'reason'].includes(key)) ||
    !opts.who?.trim() ||
    opts.who.trim().length > 128 ||
    !opts.reason?.trim() ||
    opts.reason.trim().length > 2048
  ) {
    console.error('wait requires --who (1-128 characters) and --reason (1-2048 characters)');
    process.exit(1);
  }
}
if (terminalCommand === 'no-change' || terminalCommand === 'blocked') {
  if (!opts.reason?.trim()) {
    console.error(`${terminalCommand} requires --reason`);
    process.exit(1);
  }
}

function resolveTerminalPreset(command) {
  switch (command) {
    case 'complete':
      return { status: 'complete', outcome: 'success', disposition: 'fixed' };
    case 'no-change':
      return {
        status: 'complete',
        outcome: 'success',
        disposition: opts['already-fixed'] ? 'already_fixed' : 'not_reproducible',
      };
    case 'blocked':
      return { status: 'blocked', outcome: 'partial', disposition: 'blocked' };
    default:
      usage();
      return null;
  }
}

function terminalContractPath(taskDir, taskPath) {
  const scopedPath = path.join(taskDir, terminalContractInputForChecklist(path.basename(taskPath)));
  if (fs.existsSync(scopedPath)) return scopedPath;
  return path.join(taskDir, 'inputs', 'worker-terminal-contract.json');
}

function loadTerminalContract(taskDir, taskPath) {
  const contractPath = terminalContractPath(taskDir, taskPath);
  if (fs.existsSync(contractPath)) {
    return JSON.parse(fs.readFileSync(contractPath, 'utf8'));
  }
  const flowType = inferFlowType(taskPath);
  return flowType ? resolveWorkerTerminalContract(null, flowType) : null;
}

function staleClaim(step) {
  const [checklist, signalFile] = [path.basename(taskPath), path.basename(signalPath)];
  const contract = loadTerminalContract(taskDir, taskPath);
  return proofArtifacts.claimOlderThanEvidence(taskDir, checklist, step, contract, signalFile);
}

function taskFileExists(taskDir, storedPath) {
  try {
    return fs.statSync(path.join(taskDir, storedPath)).isFile();
  } catch {
    return false;
  }
}

function assertArtifactFile(taskDir, storedPath) {
  const abs = path.join(taskDir, storedPath);
  if (!fs.existsSync(abs)) {
    console.error(`missing required artifact: ${storedPath}`);
    process.exit(1);
  }
  if (storedPath.endsWith('.md')) {
    const text = fs.readFileSync(abs, 'utf8').trim();
    if (!text) {
      console.error(`${storedPath} exists but is empty`);
      process.exit(1);
    }
  }
}

function assertRequiredArtifacts(taskDir, terminalCommand, contract) {
  if (!contract) return;
  const expanded = expandedArtifactsForCommand(contract, terminalCommand, (rel) =>
    taskFileExists(taskDir, rel),
  );
  for (const storedPath of expanded.artifacts) {
    if (storedPath === LEARNINGS_ARTIFACT && opts['skip-learnings']) continue;
    assertArtifactFile(
      taskDir,
      resolveWorkerTerminalArtifactPath(
        taskDir,
        storedPath,
        contract.recordedEvidenceContractVersion ?? 0,
      ),
    );
  }
}

function assertNoChangeReport(taskDir) {
  const reportAbs = path.join(taskDir, NO_CHANGE_REPORT);
  if (!fs.existsSync(reportAbs) || fs.statSync(reportAbs).size === 0) {
    console.error(`missing required report: ${NO_CHANGE_REPORT}`);
    process.exit(1);
  }
  return NO_CHANGE_REPORT;
}

function assertLearningsArtifact(taskDir) {
  const learningsAbs = path.join(taskDir, LEARNINGS_ARTIFACT);
  if (!fs.existsSync(learningsAbs)) {
    console.error(`missing required artifact: ${LEARNINGS_ARTIFACT}`);
    process.exit(1);
  }
  const text = fs.readFileSync(learningsAbs, 'utf8').trim();
  if (!text) {
    console.error(`${LEARNINGS_ARTIFACT} exists but is empty — write at least one bullet`);
    process.exit(1);
  }
  return LEARNINGS_ARTIFACT;
}

function readArtifactText(taskDir, relativePath) {
  const artifactAbs = path.join(taskDir, 'artifacts', relativePath);
  if (!fs.existsSync(artifactAbs)) return null;
  const text = fs.readFileSync(artifactAbs, 'utf8').trim();
  return text || null;
}

function inferFlowType(taskPath) {
  let head = '';
  try {
    head = fs.readFileSync(taskPath, 'utf8').split('\n').slice(0, 24).join('\n');
  } catch {
    return null;
  }
  const workerMatch = head.match(/^#\s*Worker:\s*([^\n]+)/im);
  if (workerMatch) {
    const label = workerMatch[1]
      .split(/\s+[—-]\s+/)[0]
      .trim()
      .toLowerCase();
    if (label.includes('fix-bug') || label.includes('fix bug')) return 'fix-bug';
    if (label.includes('review-pr') || label.includes('review pr')) return 'review-pr';
    if (label.includes('pr-complete') || label.includes('pr complete')) return 'pr-complete';
    if (label.includes('update-branch') || label.includes('update branch')) return 'update-branch';
    if (label.includes('ci-fix') || label.includes('ci fix')) return 'ci-fix';
    if (label.includes('review fix') || label.includes('review-fix')) return 'review-fix';
    if (label.includes('review')) return 'review';
    if (label.includes('interactive dev')) return 'dev';
    if (/\bdev\b/.test(label) && !label.includes('review')) return 'dev';
  }
  return null;
}

function assertWorkerReport(taskDir, taskPath) {
  const flowType = inferFlowType(taskPath);
  const candidates = flowType
    ? (FLOW_REPORT_ARTIFACTS[flowType] ?? FALLBACK_REPORT_ARTIFACTS)
    : FALLBACK_REPORT_ARTIFACTS;
  const found = candidates.find((name) => readArtifactText(taskDir, name));
  if (found) return `artifacts/${found}`;
  console.error(
    `missing required worker report — expected non-empty artifacts/{${candidates.join(', ')}}`,
  );
  process.exit(1);
  return null;
}

/** Set when completion was refused only over proof the worker can refresh. */
let refusalIsRecoverable = false;

function assertArtifactContract(taskDir, taskPath, contract, terminalCommand) {
  if (!fs.existsSync(ARTIFACT_CONTRACT_SCRIPT)) {
    console.error(`missing artifact contract script: ${ARTIFACT_CONTRACT_SCRIPT}`);
    process.exit(1);
  }
  const contractPath = terminalContractPath(taskDir, taskPath);
  const args = [ARTIFACT_CONTRACT_SCRIPT, taskDir];
  if (terminalCommand) args.push('--terminal', terminalCommand);
  // The checker must judge the checklist this mark is completing, and read the
  // claims from the signal this mark writes, not from names it re-derives.
  args.push(
    '--proof-checklist',
    path.basename(taskPath),
    '--proof-signal',
    path.basename(signalPath),
  );
  // This explicit flag keeps project opt-ins compatible with older checkers.
  // Current checkers also enforce registered verdicts on terminal complete.
  if (terminalCommand === 'complete' && contract?.acceptance?.require === true) {
    let criteria;
    try {
      criteria = requireHandoffAcceptanceCriteria(taskDir);
    } catch (err) {
      // Fail closed, the same way the gateway's backup check does: a handoff the
      // engine cannot read hides whether the criteria were judged, and dropping
      // the rule the project asked for is how an unproven run closes.
      if (!(err instanceof AcceptanceRefusal)) throw err;
      console.error(err.message);
      process.exit(1);
    }
    if (criteria.length > 0) args.push('--require-acceptance-status');
  }
  if (fs.existsSync(contractPath)) {
    args.push('--contract', contractPath);
    if (opts['skip-learnings']) args.push('--skip-learnings');
  } else {
    // No persisted contract file — honor the resolved builtin contract instead of
    // assuming learnings: reviewer flows (review, review-fix) require their
    // feedback/report artifact, not artifacts/learnings.md.
    const contractRequiresLearnings = contract
      ? (contract.commands?.[terminalCommand ?? 'complete']?.artifacts ?? []).includes(
          LEARNINGS_ARTIFACT.split(path.sep).join('/'),
        )
      : true;
    if (!opts['skip-learnings'] && contractRequiresLearnings) args.push('--require-learnings');
    if (contract?.flowType !== 'pr-complete' && taskFileExists(taskDir, 'artifacts/recipe.json')) {
      args.push('--require-recipe-coverage-if-recipe', '--require-recipe-quality-if-recipe');
    }
  }
  const result = spawnSync(process.execPath, args, { encoding: 'utf8' });
  if (result.status !== 0) {
    if (result.stderr) process.stderr.write(result.stderr);
    if (result.stdout) process.stdout.write(result.stdout);
    refusalIsRecoverable = (result.stdout ?? '')
      .split('\n')
      .includes(proofArtifacts.RECOVERABLE_REFUSAL);
    process.exit(result.status ?? 1);
  }
  // A passing contract can still carry warnings, such as learnings v1 issues.
  if (result.stderr) process.stderr.write(result.stderr);
}

/** Learnings v1 issues, shown on any step mark while the worker can still fix the file. */
function warnLearnings(taskDir) {
  if (!fs.existsSync(path.join(taskDir, LEARNINGS_ARTIFACT))) return;
  const result = spawnSync(process.execPath, [LEARNINGS_CHECK_SCRIPT, taskDir], {
    encoding: 'utf8',
  });
  if (result.stderr) process.stderr.write(result.stderr);
}

// Engine proof attempts that nothing selects are evidence completion never checks and
// publication cannot use. Completion names the attempt to select; it never picks one.
function assertRecipeAttemptSelected(taskDir) {
  const runs = path.join(taskDir, 'artifacts', 'recipe-runs');
  const directories = (dir) => {
    try {
      return fs
        .readdirSync(dir, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name);
    } catch (error) {
      if (error.code === 'ENOENT') return [];
      throw error;
    }
  };
  const isAttempt = (name) => taskFileExists(runs, path.join(name, 'evidence-manifest.json'));
  // An attempt is any directory under recipe-runs holding a manifest (`<id>`, the harness's
  // `attempts/<id>`, or a deeper --artifacts-dir).
  const attempts = [];
  const visit = (relative) => {
    for (const name of directories(path.join(runs, relative))) {
      const child = relative ? `${relative}/${name}` : name;
      if (isAttempt(child)) attempts.push(child);
      visit(child); // a retry may sit inside a failed attempt (recipe-runs/first/retry)
    }
  };
  // Recipe-free tasks load nothing: the selection helper needs the built protocol package.
  const pointerFile = path.join(taskDir, 'artifacts', 'latest-valid-recipe-run.json');
  if (!fs.existsSync(pointerFile) && !fs.existsSync(runs)) return;
  const pointer = fs.existsSync(pointerFile)
    ? require('./retained-recipe-attempt.cjs').readRecipeAttemptSelection(taskDir)
    : null;
  const taskRecipe = taskFileExists(taskDir, 'artifacts/recipe.json');
  if (pointer && taskRecipe) return;
  visit('');
  attempts.sort();
  if (attempts.length === 0) return;
  if (pointer) {
    const selected = `artifacts/${pointer.relativeArtifactRoot}`;
    console.error(
      `artifacts/recipe.json is missing, so completion checks no evidence for the selected proof attempt ${selected}. Copy ${selected}/recipe.json to artifacts/recipe.json, then complete again.`,
    );
    process.exit(1);
  }
  const passed = [];
  const unreadable = [];
  for (const name of attempts) {
    try {
      const summary = JSON.parse(fs.readFileSync(path.join(runs, name, 'summary.json'), 'utf8'));
      if (summary.status === 'pass' && summary.stopAfterNode === undefined) passed.push(name);
    } catch (error) {
      unreadable.push(`recipe-runs/${name}/summary.json (${error.message})`);
    }
  }
  const quote = (value) => `'${value.replaceAll("'", `'\\''`)}'`;
  const select = (name) =>
    `node ${quote(path.join(__dirname, 'retained-recipe-attempt.cjs'))} ${quote(taskDir)} ${quote(path.join(runs, name))}`;
  const next =
    passed.length === 0
      ? `${unreadable.length ? 'No passing attempt could be verified' : 'None of them passed'}: rerun the proof with RECIPE_TASK_DIR set in the same command so its passing attempt is selected.`
      : `Select the proof attempt this task claims, for example:\n  ${select(passed[0])}\nPassing attempts: ${passed.map((name) => `recipe-runs/${name}`).join(', ')}.`;
  const unread = unreadable.length ? `\nUnreadable summaries: ${unreadable.join('; ')}.` : '';
  console.error(
    `artifacts/recipe-runs holds proof attempts (${attempts.map((name) => `recipe-runs/${name}`).join(', ')}) but artifacts/latest-valid-recipe-run.json selects none. ${next}${unread}`,
  );
  process.exit(1);
}

function assertTerminalPackagedEvidence(taskPath, taskDir, terminalCommand) {
  if (terminalCommand === 'blocked') return;
  const flowType = loadTerminalContract(taskDir, taskPath)?.flowType;
  if (terminalCommand === 'complete' && shouldAssertRecipeAttemptSelected(flowType))
    assertRecipeAttemptSelected(taskDir);

  const contract = loadTerminalContract(taskDir, taskPath);
  if (contract) {
    assertRequiredArtifacts(taskDir, terminalCommand, contract);
    assertArtifactContract(taskDir, taskPath, contract, terminalCommand);
    return;
  }

  if (terminalCommand === 'no-change') {
    assertNoChangeReport(taskDir);
  } else if (terminalCommand === 'complete') {
    assertWorkerReport(taskDir, taskPath);
  }

  if (!opts['skip-learnings']) {
    assertLearningsArtifact(taskDir);
  }

  if (terminalCommand === 'complete' || terminalCommand === 'no-change') {
    assertArtifactContract(taskDir, taskPath, undefined, terminalCommand);
  }
}

function buildSignalUpdate(
  signal,
  terminal,
  target,
  timing,
  events,
  now,
  taskPath,
  _taskDir,
  outOfOrder = [],
) {
  const sameAttempt =
    !isStartCommand ||
    (signal.waitingForOperator && !process.env.FARMSLOT_SIGNAL_ATTEMPT_ID) ||
    (process.env.FARMSLOT_SIGNAL_ATTEMPT_ID &&
      signal.attemptId === process.env.FARMSLOT_SIGNAL_ATTEMPT_ID);
  const base = {
    ...pickSignalPassthrough(signal),
    ...(isStartCommand && !sameAttempt
      ? { attemptId: process.env.FARMSLOT_SIGNAL_ATTEMPT_ID || randomUUID() }
      : {}),
    step: target?.label ?? signal.step ?? 'complete',
    checklistTiming: {
      schemaVersion: 1,
      source: timing.source || path.basename(taskPath),
      events,
      ...(outOfOrder.length ? { outOfOrder } : {}),
    },
    timestamp: now,
    ...operatorWaitHistory(signal, now, { reset: !sameAttempt, closeWait: stepToken !== 'wait' }),
    ...(stepToken === 'wait'
      ? {
          waitingForOperator: {
            who: opts.who.trim(),
            reason: opts.reason.trim(),
            since: signal.waitingForOperator?.since ?? now,
          },
        }
      : {}),
  };

  if (!terminal) {
    return { ...base, status: 'running' };
  }

  const preset = resolveTerminalPreset(terminal.command);
  const next = {
    ...base,
    status: preset.status,
    outcome: preset.outcome,
    disposition: preset.disposition,
    ...(opts.reason ? { reason: opts.reason } : {}),
    ...(terminal.command === 'complete' && opts['no-review'] ? { needsReview: false } : {}),
    ...(opts['skip-learnings'] ? { artifactWaivers: { learnings: true } } : {}),
  };

  const contract = terminal ? loadTerminalContract(_taskDir, taskPath) : null;
  if (terminal.command === 'no-change') {
    next.evidence = {
      reportPath: contract?.commands?.['no-change']?.report ?? NO_CHANGE_REPORT,
    };
  } else if (terminal.command === 'complete') {
    const reportPath = contract?.commands?.complete?.report;
    if (reportPath) next.evidence = { reportPath };
  }

  return next;
}

function resolveTarget(taskPath, stepNumber, markLast) {
  const original = fs.readFileSync(taskPath, 'utf8');
  const parsed = parseChecklist(original);
  let item = null;
  if (stepNumber != null) {
    item = parsed.items.find((entry) => entry.stepNumber === stepNumber) ?? null;
    if (!item) {
      console.error(`checklist step ${stepNumber} not found in ${taskPath}`);
      process.exit(1);
    }
  } else if (markLast) {
    const unchecked = parsed.items.filter((entry) => !entry.checked);
    item = unchecked.length ? unchecked[unchecked.length - 1] : null;
  }
  let updated = original;
  if (item) {
    // Also covers `--mark-last`: the parent must not tick a box whose child is
    // still open, whichever way the row was chosen.
    assertStepNotOwnedBySubtask(item.stepNumber);
    const dir = path.dirname(taskPath);
    const checklist = path.basename(taskPath);
    const contract = loadTerminalContract(dir, taskPath);
    if (!item.checked) {
      // Steps are claimed in order: a claim past an open step stands on undone work (CI before
      // a baseline). A step an open registered child holds was reached; completion gates it.
      const held = { open: openSubtaskUnits(taskDir), checklist };
      const earlier = checklistOrder.firstUnmarkedEarlierStep(parsed.items, item.stepNumber, held);
      if (earlier) {
        const optional = checklistOrder.declared(dir, checklist, contract);
        const when = optional.get(earlier.stepNumber);
        console.error(
          `step ${item.stepNumber} cannot be marked while step ${earlier.stepNumber} ` +
            `(${earlier.label}) is unchecked. ` +
            (when
              ? `That step is optional (${when}); skip it with ` +
                `${path.join(dir, 'mark')} ${earlier.stepNumber} --skip "<reason>"`
              : 'Do that step first.'),
        );
        process.exit(1);
      }
      if (skipReason !== null) {
        // Only the template grants a skip, and only with a reason on the record.
        const when = checklistOrder.declared(dir, checklist, contract).get(item.stepNumber);
        if (!when) {
          console.error(
            `step ${item.stepNumber} is not declared optional, so it cannot be skipped. ` +
              'Do the step, or stop with ' +
              `${path.join(dir, 'mark')} blocked --reason "<why>".`,
          );
          process.exit(1);
        }
      }
      // A tick is the claim, so a step that declares its proof cannot be checked
      // before that evidence exists. A skipped step claims nothing, so it needs
      // none. Re-marking an already-checked row stays idempotent: completion,
      // not this path, judges evidence that went away.
      if (skipReason === null) {
        const pending = proofArtifacts.pending(dir, checklist, item.stepNumber, contract);
        if (pending) {
          console.error(pending);
          process.exit(1);
        }
      }
    }
    try {
      // A deterministic step cannot be optional, so a skip never reaches a
      // declared command: this runs for the step that declares one, or nothing.
      deterministicChecks.execute(dir, checklist, item.stepNumber);
    } catch (error) {
      console.error(error.message);
      process.exit(1);
    }
    const nextLines = [...parsed.lines];
    markStepInLines(nextLines, item);
    updated = nextLines.join('\n');
    if (updated !== original) atomicWrite(taskPath, updated);
  }
  return item
    ? { stepNumber: item.stepNumber, label: item.label }
    : { stepNumber: null, label: 'complete' };
}

const taskDir = path.dirname(signalPath);

/**
 * The flags of the `mark complete` a final row tells the worker to run, when
 * `mark N` names that row, every other row is checked, and the signal is
 * running. Null otherwise.
 *
 * Every template ends with a row that tells the worker to run `<task>/mark
 * complete --mark-last`, on the row's own line or under it, some with
 * `--checklist`/`--signal` before `complete`. A worker that ticks it with
 * `mark N` instead claims the run is done, yet the signal stays running and the
 * gateway waits for it forever (run ee26591f, fix round 2). Re-marking a row
 * already ticked that way is the same claim, so a worker stuck there recovers
 * by repeating it. Only the command form counts (`/mark`), so prose such as
 * "do not mark complete" never routes.
 */
function completionRowFlags() {
  if (stepNumber == null || skipReason !== null) return null;
  const { items } = parseChecklist(fs.readFileSync(taskPath, 'utf8'));
  const last = items[items.length - 1];
  if (!last || last.stepNumber !== stepNumber) return null;
  if (items.slice(0, -1).some((entry) => !entry.checked)) return null;
  if (readJson(signalPath).status !== 'running') return null;
  const instruction = `${last.rawLabel}\n${last.detail ?? ''}`.match(
    /\/mark(?:[ \t]+--(?:checklist|signal)[ \t]+\S+)*[ \t]+complete\b((?:[ \t]+--[a-z-]+)*)/,
  );
  if (!instruction) return null;
  // The current checklist and signal are passed below, so only the flags are kept.
  const flags = instruction[1].trim().split(/\s+/).filter(Boolean);
  return [...new Set(['--mark-last', ...flags])].filter((flag) =>
    ['--mark-last', '--no-review', '--skip-learnings'].includes(flag),
  );
}

const completionFlags = completionRowFlags();
if (completionFlags) {
  // Marking the row again restates its claim, as on any other row: completion ticks an open row
  // only, so without this a proof rewritten after the row's mark would be refused every time.
  if (staleClaim(stepNumber)) proofArtifacts.restateRecordedClaim(signalPath, stepNumber);
  // Run the instructed command itself, for the same caller, so the claim passes every check
  // `mark complete` makes. A refusal says why, and marking the row again retries.
  console.log(
    `step ${stepNumber} is the completion row: running mark complete ${completionFlags.join(' ')}`,
  );
  const completed = spawnSync(
    process.execPath,
    [
      __filename,
      taskDir,
      '--checklist',
      path.basename(taskPath),
      '--signal',
      path.basename(signalPath),
      'complete',
      ...completionFlags,
    ],
    { stdio: 'inherit', env: markCallerEnv() },
  );
  process.exit(completed.status ?? 1);
}

function autonomousContract() {
  try {
    return loadTerminalContract(taskDir, taskPath)?.mode === 'autonomous';
  } catch {
    return false; // The contract check below reports an unreadable contract.
  }
}
function unattendedContract() {
  try {
    return loadTerminalContract(taskDir, taskPath)?.unattendedCompletion === true;
  } catch {
    return false; // The contract check below reports an unreadable contract.
  }
}

/** The refusal text, trimmed to what fits a signal reason. */
function refusalReason(captured) {
  const text = captured.join('').trim();
  return text.length > 1500 ? `${text.slice(0, 1500)}…` : text;
}

// No operator answers a refused completion in an autonomous run (every blind
// eval trial): the worker must end it, not wait for a review that never comes.
//
// The stamp is sufficient by itself. It is written only where the run declares
// `review: false`, which already says nobody attends, and a role checklist's
// contract carries no `mode` at all — the gateway syncs it without one — so
// requiring autonomous mode as well meant the stamp it inherits could never be
// consulted and the stall stayed exactly where it was.
if (terminalCommand === 'complete' && (autonomousContract() || unattendedContract())) {
  // On an unattended run the gateway stamped `unattendedCompletion`: nobody will
  // read the advice below, so the refusal itself ends the run. The trial is then
  // scored as a refusal with its cause, instead of parking until a human aborts
  // it hours later.
  if (unattendedContract()) {
    const captured = [];
    const inherited = process.stderr.write.bind(process.stderr);
    process.stderr.write = (chunk, ...rest) => {
      captured.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
      return inherited(chunk, ...rest);
    };
    process.on('exit', (code) => {
      if (code === 0) return;
      // Read the checklist now, not when this hook was installed: `complete
      // --mark-last` ticks its final row after that point, and every standard
      // template finishes that way. Sampling early left a fully marked run
      // looking unfinished, so an acceptance refusal it could never clear would
      // have parked it — the F6 stall, rebuilt.
      //
      // A refusal ends the run only when every step is marked: the worker has
      // nothing left to try and the trial is scored as a refusal (F6, run
      // 8cb5aea2). With steps outstanding it is the ordinary kind — a premature
      // complete, a missing artifact it can still write — and ending the run
      // there abandons a worker that was still working (GLM eval 4cba5c2f).
      if (!checklistFullyChecked(taskPath)) return;
      // Stale proof is that ordinary kind too, even with every row checked: the evidence is
      // there and the refusal names the mark or rerun that settles it (ext-48422 reran its
      // unchanged recipe after marking the proof row). A worker that stops here instead is
      // still ended by the gateway's idle handling.
      if (refusalIsRecoverable) {
        inherited(
          'This refusal does not end the run: refresh the proof as it says, then run ' +
            `${path.join(taskDir, 'mark')} complete again.\n`,
        );
        return;
      }
      const reason = refusalReason(captured);
      const ended = spawnSync(
        process.execPath,
        [
          __filename,
          taskDir,
          '--checklist',
          path.basename(taskPath),
          'blocked',
          '--reason',
          reason || 'completion was refused and this run has no operator',
        ],
        { encoding: 'utf8' },
      );
      inherited(
        ended.status === 0
          ? 'This run has no operator, so the refusal above ended it: the signal is blocked with ' +
              'that reason.\n'
          : `This run has no operator and ending it failed: ${
              ended.stderr || ended.error?.message || `exit ${ended.status}`
            }\n`,
      );
    });
  } else {
    process.on('exit', (code) => {
      if (code !== 0)
        console.error(
          'This autonomous run has no operator: a refused completion reaches no gate or reviewer. ' +
            'Fix the refusal above and mark complete again, or end the run with it: ' +
            `${path.join(taskDir, 'mark')} blocked --reason "<the refusal>"`,
        );
    });
  }
}
if (terminalCommand === 'complete') materializeReviewCoverage(taskDir);

// Reviewers and pr-complete without a fresh local recipe run do not validate worker/inherited manifests.
function assertEvidenceManifests() {
  const contract = loadTerminalContract(taskDir, taskPath);
  if (!shouldEnforceRecipeContract(contract, taskDir)) return;
  const manifestPath = 'artifacts/evidence-manifest.json';
  const paths = new Set([
    manifestPath,
    resolveWorkerTerminalArtifactPath(
      taskDir,
      manifestPath,
      contract?.recordedEvidenceContractVersion ?? 0,
    ),
  ]);
  const issues = [];
  for (const file of paths) {
    let bytes;
    try {
      bytes = fs.readFileSync(path.join(taskDir, file), 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') continue;
      throw error;
    }
    let manifest;
    try {
      manifest = JSON.parse(bytes);
    } catch (error) {
      issues.push(`${file}: invalid JSON: ${error.message}`);
      continue;
    }
    const manifestIssues =
      terminalCommand === 'complete' || terminalCommand === 'no-change'
        ? evidenceManifestArtifacts(manifest, path.posix.dirname(file), (ref) =>
            taskFileExists(taskDir, ref),
          ).issues
        : validateEvidenceManifest(manifest);
    issues.push(...manifestIssues.map((issue) => `${file}: ${issue}`));
  }
  if (issues.length > 0) {
    console.error(`Invalid evidence manifest:\n${issues.map((issue) => `- ${issue}`).join('\n')}`);
    process.exit(1);
  }
}

if (stepNumber != null || terminalCommand === 'complete' || terminalCommand === 'no-change') {
  assertEvidenceManifests();
}
if (stepNumber != null) warnLearnings(taskDir);

/**
 * A step owned by a child unit belongs to that child until it is settled
 * (`complete` or `done` — a `blocked` child keeps ownership). The child's
 * `complete` ticks the box, so a later `mark N` on it is an idempotent no-op.
 */
function assertStepNotOwnedBySubtask(stepNumber) {
  if (stepNumber == null) return;
  if (path.basename(taskPath) === 'CHECKLIST.md' && pendingInitialAcceptanceDerivation(taskDir)) {
    console.error('Complete the derive-acceptance child on step 1 before marking task steps.');
    process.exit(1);
  }
  const refusal = proofArtifacts.subtaskOwnerRefusal(taskDir, path.basename(taskPath), stepNumber);
  if (!refusal) return;
  console.error(refusal);
  process.exit(1);
}

/** Every child of the completing checklist must be settled before it reports success. */
function assertNoOpenSubtasks(command) {
  const open = openSubtaskUnits(
    taskDir,
    completingParentSignal(path.basename(taskPath), path.basename(signalPath)),
  );
  if (open.length === 0) return;
  console.error(openSubtaskRefusal(open, command));
  process.exit(1);
}

// A proof trial records incomplete work as a measurement; it does not request a repair.
const proofMeasurement =
  terminalCommand !== 'blocked' &&
  Boolean(terminalCommand && isProofMeasurementContract(loadTerminalContract(taskDir, taskPath)));
// `blocked` stays available while a child is open: the run is blocked either way.
const proofJudge = Boolean(
  terminalCommand &&
  terminalCommand !== 'blocked' &&
  loadTerminalContract(taskDir, taskPath)?.flowType === 'review' &&
  isProofMeasurementTask(taskDir),
);
if (
  !proofMeasurement &&
  !proofJudge &&
  (terminalCommand === 'complete' || terminalCommand === 'no-change')
) {
  assertNoOpenSubtasks(terminalCommand);
}
if (
  // `complete` only. `no-change` is a documented early exit: the fix-bug and
  // review-fix templates tell a worker that finds the bug already fixed or not
  // reproducible to write its reports and call plain `mark no-change`, leaving
  // the implementation, commit and PR rows unchecked. Requiring a full
  // checklist there would refuse the exit the template asks for.
  terminalCommand === 'complete' &&
  !proofMeasurement &&
  !opts['skip-checklist']
) {
  // Every success claims the checklist is done, so every success checks it.
  // This was gated on --mark-last, which meant a plain `mark complete` never
  // looked: GLM eval 4cba5c2f completed with nothing marked at all, and the
  // order rule cannot catch that either, since it only reports steps left
  // behind the last checked one and there was no checked one. `--mark-last`
  // still tolerates the row it is about to tick itself.
  assertChecklistComplete(taskPath, { allowOneUnchecked: opts['mark-last'] === true });
}
// A terminal verdict (no-change writes `complete` too) stays put on `./mark N`: see
// proofArtifacts.remarkTerminalStep, shared with the CLI (a child owning the step answers first).
const terminalStatus = stepNumber != null ? readJson(signalPath).status : null;
if (terminalStatus === 'complete' || terminalStatus === 'blocked') {
  const remark = proofArtifacts.remarkTerminalStep({
    taskDir,
    checklist: path.basename(taskPath),
    signalFile: path.basename(signalPath),
    stepNumber,
    status: terminalStatus,
    contract: loadTerminalContract(taskDir, taskPath),
    resume: `${path.join(taskDir, 'mark')} start`,
  });
  (remark.ok ? console.log : console.error)(remark.message);
  process.exit(remark.ok ? 0 : 1);
}
// `start` must not re-open a run that already ended. GLM eval 4cba5c2f marked a
// terminal blocked signal and then called start, which reset it to running with
// a fresh attempt id while the gateway had already moved the run to review: the
// worker went on marking steps nobody was watching.
//
// A legitimate re-dispatch never meets this: replaying any step that relaunches
// a worker removes a finished SIGNAL.json and the role signals first
// (methods/run/replay-step.ts, "cleared finished worker signals"), and an
// initial dispatch has no signal yet. A running signal is deliberately left
// there for admission to replace, and `blocked` stays resumable, so neither
// reaches the refusal below. A replay at or before write-task regenerates the
// task into a new directory instead, so this file is not reached at all. So a terminal signal still on disk means the
// worker is restarting itself inside a run that is over, which is the case to
// refuse. The guard deliberately does not
// consult FARMSLOT_SIGNAL_ATTEMPT_ID: only the review terminal sets it
// (agent-runtime/scripts/review-terminal.cjs), so for a worker run it would
// never be present and would decide nothing.
if (isStartCommand) {
  const existing = readJson(signalPath);
  // `blocked` stays resumable: a worker that blocked and is then told to carry
  // on calls start and keeps its checked boxes, which is the contract the
  // harness tests pin. The eval only reached that door because a premature
  // complete had manufactured a blocked signal; with completion refusing an
  // incomplete checklist and a refusal no longer ending the run, that signal
  // never exists. A successful verdict is different: nothing resumes a run that
  // finished, and before this a start on `complete` fell straight through and
  // destroyed the record of a run parked at its human gate.
  // `complete` covers a no-change run too: that command writes status
  // 'complete' with disposition already_fixed or not_reproducible
  // (resolveTerminalPreset above), so there is no 'no-change' status to test.
  if (existing && existing.status === 'complete') {
    console.error(
      `signal already terminal: status=${existing.status}` +
        (existing.disposition ? ` (${existing.disposition})` : '') +
        '; start does not re-open it. ' +
        'This run finished; a re-dispatch clears the signal first. ' +
        `Fix what the refusal reported and mark the run again, or stop with ${path.join(taskDir, 'mark')} blocked --reason "<why>".`,
    );
    process.exit(1);
  }
}
// Before resolveTarget, which ticks the box.
const review = admitReviewMark(taskPath, signalPath, {
  stepNumber,
  markLast: Boolean(terminalCommand && opts['mark-last']),
  skipped: skipReason !== null,
  complete: terminalCommand === 'complete',
});
if (review.refusal) {
  console.error(review.refusal);
  process.exit(1);
}
const target =
  isStartCommand || isOperatorCommand
    ? { stepNumber: null, label: 'started' }
    : resolveTarget(taskPath, stepNumber, Boolean(terminalCommand && opts['mark-last']));

const now = new Date().toISOString();
const signal = readJson(signalPath);
if (isOperatorCommand && (signal.status !== 'running' || !signal.attemptId)) {
  console.error(`${stepToken} requires an active signal; use ./mark start first`);
  process.exit(1);
}
if (
  isOperatorCommand &&
  process.env.FARMSLOT_SIGNAL_ATTEMPT_ID &&
  signal.attemptId !== process.env.FARMSLOT_SIGNAL_ATTEMPT_ID
) {
  console.error('operator mark belongs to a different worker attempt');
  process.exit(1);
}
if (stepToken === 'resume' && !signal.waitingForOperator) {
  console.log('signal is already resumed');
  process.exit(0);
}
if (isOperatorCommand || (isStartCommand && signal.waitingForOperator))
  target.label = signal.step ?? 'started';
// The launcher owns the attempt. Descendants may repeat bootstrap, but must not
// replace the parent's identity or reset progress within that same attempt.
if (
  isStartCommand &&
  process.env.FARMSLOT_SIGNAL_ATTEMPT_ID &&
  signal.attemptId === process.env.FARMSLOT_SIGNAL_ATTEMPT_ID &&
  signal.status === 'running' &&
  !signal.waitingForOperator
) {
  console.log('signal already started');
  process.exit(0);
}
const timing =
  signal.checklistTiming && typeof signal.checklistTiming === 'object'
    ? signal.checklistTiming
    : { schemaVersion: 1, source: path.basename(taskPath), events: [] };
const events = Array.isArray(timing.events) ? [...timing.events] : [];

const recordedEvent = events.findIndex(
  (event) =>
    event && (event.stepNumber === target.stepNumber || event.index === target.stepNumber - 1),
);
if (!isStartCommand && target.stepNumber != null && recordedEvent === -1) {
  events.push({
    stepNumber: target.stepNumber,
    label: target.label,
    checkedAt: now,
    ...review.fields,
    // Two different claims, two fields. `reason` is why a step was waived and
    // is what the order check quotes back when a skip was not declared; `note`
    // is what the worker observed doing a step it did perform. Sharing one key
    // would let a later note overwrite a waiver's rationale.
    ...(skipReason !== null ? { skipped: true, reason: skipReason } : {}),
    ...(noteReason !== null ? { note: noteReason } : {}),
  });
} else if (!isStartCommand && target.stepNumber != null) {
  // Re-marking stays a no-op, except for a declared proof rewritten after the first tick:
  // completion refuses evidence newer than its claim, and this re-mark restates the claim
  // over the repaired proof (the sanctioned repair path, not a second tick).
  const stale = staleClaim(target.stepNumber);
  // A re-mark restates the claim, so a new note replaces the old one rather
  // than leaving rationale from a statement the worker has moved past. A
  // waiver's own reason is never touched: a step skipped and then rechecked
  // after a rebase keeps why it was waived and gains what the recheck found.
  if (noteReason !== null) events[recordedEvent] = { ...events[recordedEvent], note: noteReason };
  if (stale) events[recordedEvent] = { ...events[recordedEvent], remarkedAt: now };
}

// Ticks recorded after a later-numbered step. Order alone says nothing about the
// work, so it is kept with the run record and never refuses a mark.
const outOfOrder = proofArtifacts.outOfOrderMarks(events);

if (terminalCommand) {
  assertTerminalPackagedEvidence(taskPath, taskDir, terminalCommand);
}

const next = buildSignalUpdate(
  signal,
  terminalCommand ? { command: terminalCommand } : null,
  target,
  timing,
  events,
  now,
  taskPath,
  taskDir,
  outOfOrder,
);
// Re-marking a step that is already done changes nothing: the box was checked
// and its timing event already exists, so the only difference from the stored
// signal would be a fresh `timestamp`. Compare content, never the command: that
// keeps `start` (new attemptId), a terminal mark (new status), a resume from
// `blocked`, and a box checked by hand without an event all writing as before,
// while a genuinely empty re-mark stays a no-op.
const alreadyRecorded = !isStartCommand && !terminalCommand && signalContentUnchanged(signal, next);

if (alreadyRecorded) {
  console.log(`already marked ${target.stepNumber}: ${target.label}`);
} else {
  // One signal writer for the parent and child paths, so their bytes and mode
  // cannot drift (mark-io.cjs writeSignal).
  writeSignal(signalPath, next);
  if (isStartCommand) {
    console.log('signal started');
  } else if (terminalCommand) {
    console.log(
      `signal ${terminalCommand}: status=${next.status} disposition=${next.disposition ?? 'n/a'}`,
    );
  } else {
    console.log(`marked ${target.stepNumber}: ${target.label}`);
  }
}
