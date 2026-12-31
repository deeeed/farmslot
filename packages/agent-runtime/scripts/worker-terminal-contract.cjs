const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const {
  enumerateChecklistCheckboxes,
  resolveChecklistTarget,
  readFrozenTerminalContract,
} = require('./checklist-target.cjs');
const { atomicWrite } = require('./mark-io.cjs');
const { deterministicCheckout, orphanedCiBaseRef } = require('./deterministic-ci-base.cjs');
const {
  effectiveWhenPresentRules,
  expandedArtifactsForCommand,
  shouldAssertRecipeAttemptSelected,
  shouldEnforceRecipeContract,
} = require('./pr-complete-recipe-policy.cjs');
const { relaxForLead } = require('./lead-settled-contract.cjs');

/** @typedef {'complete' | 'no-change' | 'blocked'} WorkerTerminalCommand */

/**
 * @typedef {object} WorkerTerminalCommandSpec
 * @property {string} [report]
 * @property {string[]} artifacts
 */

/**
 * @typedef {object} WorkerTerminalWhenPresentRule
 * @property {string} path
 * @property {string[]} alsoRequire
 * @property {boolean} [requireRecipeQuality]
 * @property {boolean} [requireRecipeCoverage]
 */

/**
 * Acceptance-ledger rules for a terminal mark (ADR-060). `require` is the opt-in
 * that makes a missing or incomplete ledger block `complete`; it defaults to
 * false so a project whose templates do not write one yet is unaffected.
 * `allowWeak` lets a flow finish with `weak` or `missing` verdicts.
 * @typedef {object} WorkerTerminalAcceptanceRules
 * @property {boolean} [require]
 * @property {boolean} [allowWeak]
 * @property {boolean} [requireFresh]
 */

/**
 * @typedef {object} WorkerTerminalProjectConfig
 * @property {boolean} [requireSignal]
 * @property {WorkerTerminalAcceptanceRules} [acceptance]
 * @property {Partial<Record<WorkerTerminalCommand, WorkerTerminalCommandSpec>>} [complete]
 * @property {Partial<Record<WorkerTerminalCommand, WorkerTerminalCommandSpec>>} [no-change]
 * @property {Partial<Record<WorkerTerminalCommand, WorkerTerminalCommandSpec>>} [blocked]
 * @property {Record<string, Partial<Record<WorkerTerminalCommand, WorkerTerminalCommandSpec>> & {acceptance?: WorkerTerminalAcceptanceRules}>} [flows]
 * @property {WorkerTerminalWhenPresentRule[]} [whenPresent]
 */

/**
 * @typedef {object} WorkerTerminalContractDocument
 * @property {1} schemaVersion
 * @property {string} flowType
 * @property {true} [proofMeasurement] Gateway-owned QA measurement policy.
 * @property {{ result: string }} [scriptedCommand] Gateway-owned: a run with no worker, judged by its command's result.
 * @property {string} [mode]
 * @property {boolean} requireSignal
 * @property {number} [recordedEvidenceContractVersion] Gateway-owned run version projection.
 * @property {WorkerTerminalAcceptanceRules} [acceptance]
 * @property {Record<WorkerTerminalCommand, WorkerTerminalCommandSpec>} commands
 * @property {WorkerTerminalWhenPresentRule[]} whenPresent
 * @property {string} resolvedAt
 * @property {'builtin' | 'project'} source
 */

const TERMINAL_MARK_PATTERN =
  String.raw`(?:\.\/|\{\{TASK_DIR\}\}\/)mark\b(?:\s+--(?:checklist|signal)\s+\S+)*\s+` +
  String.raw`(complete|no-change|blocked)\b`;
const TERMINAL_MARK_RE = new RegExp(TERMINAL_MARK_PATTERN);
const TERMINAL_MARK_GLOBAL_RE = new RegExp(TERMINAL_MARK_PATTERN, 'g');
const TERMINAL_COMMANDS = /** @type {const} */ (['complete', 'no-change', 'blocked']);

const LEARNINGS = 'artifacts/learnings.md';

const PR_DESCRIPTION = 'artifacts/pr-description.md';

/** @type {Record<string, Record<WorkerTerminalCommand, WorkerTerminalCommandSpec>>} */
const BUILTIN_FLOW_COMMANDS = {
  dev: {
    complete: { report: PR_DESCRIPTION, artifacts: [LEARNINGS, PR_DESCRIPTION] },
    'no-change': {
      report: 'artifacts/no-change-report.md',
      artifacts: [LEARNINGS, 'artifacts/no-change-report.md'],
    },
    blocked: { artifacts: [] },
  },
  'fix-bug': {
    complete: { report: PR_DESCRIPTION, artifacts: [LEARNINGS, PR_DESCRIPTION] },
    'no-change': {
      report: 'artifacts/no-change-report.md',
      artifacts: [LEARNINGS, 'artifacts/no-change-report.md'],
    },
    blocked: { artifacts: [] },
  },
  'review-pr': {
    complete: {
      report: 'artifacts/review.md',
      artifacts: [LEARNINGS, 'artifacts/review.md', 'artifacts/line-comments.json'],
    },
    'no-change': {
      report: 'artifacts/no-change-report.md',
      artifacts: [LEARNINGS, 'artifacts/no-change-report.md'],
    },
    blocked: { artifacts: [] },
  },
  'pr-complete': {
    complete: {
      report: 'artifacts/comments-report.md',
      artifacts: [LEARNINGS, 'artifacts/comments-report.md'],
    },
    'no-change': {
      report: 'artifacts/no-change-report.md',
      artifacts: [LEARNINGS, 'artifacts/no-change-report.md'],
    },
    blocked: { artifacts: [] },
  },
  'update-branch': {
    complete: {
      report: 'artifacts/report.md',
      artifacts: [LEARNINGS, 'artifacts/report.md'],
    },
    'no-change': {
      report: 'artifacts/no-change-report.md',
      artifacts: [LEARNINGS, 'artifacts/no-change-report.md'],
    },
    blocked: { artifacts: [] },
  },
  'ci-fix': {
    complete: { report: 'artifacts/report.md', artifacts: [LEARNINGS, 'artifacts/report.md'] },
    'no-change': {
      report: 'artifacts/no-change-report.md',
      artifacts: [LEARNINGS, 'artifacts/no-change-report.md'],
    },
    blocked: { artifacts: [] },
  },
  // Reviewer flows produce feedback/report artifacts, not learnings.md — the
  // reviewer evaluates someone else's work, so the learnings requirement that
  // applies to contribution flows does not apply here (matches the templates
  // and the runtime FLOW_REPORT_ARTIFACTS mapping).
  review: {
    complete: {
      report: 'artifacts/review-feedback.md',
      artifacts: ['artifacts/review-feedback.md'],
    },
    'no-change': {
      report: 'artifacts/review-feedback.md',
      artifacts: ['artifacts/review-feedback.md'],
    },
    blocked: { artifacts: [] },
  },
  'review-fix': {
    complete: { report: 'artifacts/report.md', artifacts: ['artifacts/report.md'] },
    'no-change': {
      report: 'artifacts/no-change-report.md',
      artifacts: ['artifacts/no-change-report.md'],
    },
    blocked: { artifacts: [] },
  },
  qa: {
    complete: { report: 'artifacts/report.html', artifacts: [LEARNINGS, 'artifacts/report.html'] },
    'no-change': {
      report: 'artifacts/report.html',
      artifacts: [LEARNINGS, 'artifacts/report.html'],
    },
    blocked: { artifacts: [] },
  },
  'validate-dep': {
    complete: { report: 'artifacts/report.md', artifacts: [LEARNINGS, 'artifacts/report.md'] },
    'no-change': {
      report: 'artifacts/no-change-report.md',
      artifacts: [LEARNINGS, 'artifacts/no-change-report.md'],
    },
    blocked: { artifacts: [] },
  },
};

const DEFAULT_WHEN_PRESENT = [
  {
    path: 'artifacts/recipe.json',
    // The manifest requirement resolves to the selected engine attempt, not a root copy.
    alsoRequire: ['artifacts/recipe-coverage.md', 'artifacts/evidence-manifest.json'],
    requireRecipeQuality: true,
    requireRecipeCoverage: true,
  },
];

const DEFAULT_BLOCKED = { artifacts: [] };
const DEFAULT_NO_CHANGE = {
  report: 'artifacts/no-change-report.md',
  artifacts: [LEARNINGS, 'artifacts/no-change-report.md'],
};
const DEFAULT_COMPLETE = {
  report: 'artifacts/report.md',
  artifacts: [LEARNINGS, 'artifacts/report.md'],
};

/** @param {WorkerTerminalCommandSpec | undefined} spec */
function normalizeCommandSpec(spec) {
  if (!spec) return { artifacts: [] };
  const artifacts = [...new Set((spec.artifacts ?? []).filter(Boolean))];
  if (spec.report && !artifacts.includes(spec.report)) artifacts.unshift(spec.report);
  return {
    ...(spec.report ? { report: spec.report } : {}),
    artifacts,
  };
}

/** @param {Partial<Record<WorkerTerminalCommand, WorkerTerminalCommandSpec>> | undefined} layer */
function normalizeCommandLayer(layer) {
  /** @type {Record<WorkerTerminalCommand, WorkerTerminalCommandSpec>} */
  const out = {
    complete: normalizeCommandSpec(layer?.complete ?? DEFAULT_COMPLETE),
    'no-change': normalizeCommandSpec(layer?.['no-change'] ?? DEFAULT_NO_CHANGE),
    blocked: normalizeCommandSpec(layer?.blocked ?? DEFAULT_BLOCKED),
  };
  return out;
}

/**
 * @param {WorkerTerminalProjectConfig | null | undefined} projectConfig
 * @param {string} flowType
 * @param {{ mode?: string | null, now?: string, proofMeasurement?: true, scriptedCommand?: true, noRecipes?: true, devInteractiveProfile?: string }} [options]
 * @returns {WorkerTerminalContractDocument}
 */
function resolveWorkerTerminalContract(projectConfig, flowType, options = {}) {
  const mode = options.mode ?? undefined;
  const now = options.now ?? new Date().toISOString();
  const flowKey = String(flowType || '').trim() || 'unknown';
  const proofMeasurement = options.proofMeasurement === true;
  if (proofMeasurement && flowKey !== 'qa')
    throw new Error('Proof measurements require the QA flow');
  const scriptedCommand = options.scriptedCommand === true;
  if (scriptedCommand && proofMeasurement)
    throw new Error('A scripted command run is not a proof measurement');
  // A scripted command run has no worker: no checklist, acceptance ledger or recipe
  // evidence applies. Its terminal proof is the command's own result record.
  if (scriptedCommand)
    return {
      schemaVersion: 1,
      flowType: flowKey,
      ...(mode ? { mode } : {}),
      scriptedCommand: { result: SCRIPTED_COMMAND_RESULT },
      requireSignal: true,
      commands: {
        complete: { artifacts: [SCRIPTED_COMMAND_RESULT] },
        // A command run has no no-change outcome; the gateway refuses that signal.
        'no-change': { artifacts: [] },
        blocked: { artifacts: [] },
      },
      whenPresent: [],
      resolvedAt: now,
      source: projectConfig ? 'project' : 'builtin',
    };

  const defaultsLayer = normalizeCommandLayer({
    complete: projectConfig?.complete,
    'no-change': projectConfig?.['no-change'],
    blocked: projectConfig?.blocked,
  });

  const builtin = BUILTIN_FLOW_COMMANDS[flowKey];
  const flowLayer = projectConfig?.flows?.[flowKey];
  /** @type {Record<WorkerTerminalCommand, WorkerTerminalCommandSpec>} */
  const commands = {
    complete: normalizeCommandSpec(
      flowLayer?.complete ?? builtin?.complete ?? defaultsLayer.complete,
    ),
    'no-change': normalizeCommandSpec(
      flowLayer?.['no-change'] ?? builtin?.['no-change'] ?? defaultsLayer['no-change'],
    ),
    blocked: normalizeCommandSpec(flowLayer?.blocked ?? builtin?.blocked ?? defaultsLayer.blocked),
  };

  let requireSignal = projectConfig?.requireSignal ?? true;
  if (flowKey === 'pr-complete' && mode === 'interactive') {
    requireSignal = false;
  }

  // Reviewers and pr-complete do not require recipe rules on their terminal mark.
  const rawWhenPresent =
    flowKey === 'review'
      ? []
      : Array.isArray(projectConfig?.whenPresent)
        ? projectConfig.whenPresent.map((rule) => ({
            path: rule.path,
            alsoRequire: [...(rule.alsoRequire ?? [])],
            ...(rule.requireRecipeQuality ? { requireRecipeQuality: true } : {}),
            ...(rule.requireRecipeCoverage ? { requireRecipeCoverage: true } : {}),
          }))
        : DEFAULT_WHEN_PRESENT.map((rule) => ({ ...rule, alsoRequire: [...rule.alsoRequire] }));
  const whenPresent = effectiveWhenPresentRules({ flowType: flowKey, whenPresent: rawWhenPresent });

  const acceptanceRules =
    projectConfig?.acceptance || flowLayer?.acceptance
      ? { ...projectConfig?.acceptance, ...flowLayer?.acceptance }
      : undefined;
  const configuredAcceptance = acceptanceRules
    ? {
        ...(acceptanceRules.require ? { require: true } : {}),
        ...(acceptanceRules.allowWeak ? { allowWeak: true } : {}),
        ...(acceptanceRules.requireFresh ? { requireFresh: true } : {}),
      }
    : null;
  // Only a no-recipe trial gets an explicit false: its worker has no recipe tooling to record
  // verdicts with. A project's own `require: false` is dropped above and waives nothing.
  const acceptance = options.noRecipes
    ? { ...configuredAcceptance, require: false }
    : configuredAcceptance;

  const contract = {
    schemaVersion: 1,
    flowType: flowKey,
    ...(proofMeasurement ? { proofMeasurement: true } : {}),
    ...(mode ? { mode } : {}),
    requireSignal,
    ...(!proofMeasurement && acceptance && Object.keys(acceptance).length > 0
      ? { acceptance }
      : {}),
    commands: proofMeasurement ? { ...commands, complete: { artifacts: [] } } : commands,
    whenPresent: proofMeasurement ? [] : whenPresent,
    resolvedAt: now,
    source: projectConfig ? 'project' : 'builtin',
  };
  return relaxForLead(contract, options.devInteractiveProfile);
}

/** @param {string} content */
function templateUsesTerminalMark(content) {
  return (
    TERMINAL_MARK_RE.test(content) ||
    /mark-checklist-step\.cjs[\s\S]{0,400}?\bcomplete\b/.test(content)
  );
}

/** @param {string} content */
function templateTerminalCommands(content) {
  let scope = content;
  const checklistIdx = content.indexOf('## Checklist');
  if (checklistIdx >= 0) {
    scope = content.slice(checklistIdx);
  } else {
    const completionIdx = content.indexOf('## Completion signal');
    if (completionIdx >= 0) scope = content.slice(completionIdx);
    else {
      const taskIdx = content.indexOf('## Task');
      if (taskIdx >= 0) scope = content.slice(taskIdx);
    }
  }
  const commands = new Set();
  for (const match of scope.matchAll(TERMINAL_MARK_GLOBAL_RE)) {
    commands.add(match[1]);
  }
  if (commands.size === 0 && /mark-checklist-step\.cjs[\s\S]{0,400}?\bcomplete\b/.test(scope)) {
    commands.add('complete');
  }
  return [...commands];
}

/**
 * @param {string} templateContent
 * @param {WorkerTerminalContractDocument} contract
 */
/** @param {string} content */
function templateBodyScope(content) {
  const checklistIdx = content.indexOf('## Checklist');
  if (checklistIdx >= 0) return content.slice(checklistIdx);
  const completionIdx = content.indexOf('## Completion signal');
  if (completionIdx >= 0) return content.slice(completionIdx);
  const taskIdx = content.indexOf('## Task');
  if (taskIdx >= 0) return content.slice(taskIdx);
  return content;
}

/**
 * Deterministic structure checks beyond terminal artifact contract.
 * @param {string} templateContent
 * @param {{ roleChecklist?: boolean }} [options] roleChecklist: a nested-loop role
 *   checklist (review, review-fix, ci-fix) rendered beside an existing
 *   task dir; it may keep its own `## Task` block.
 */
function lintWorkerTemplateStructure(templateContent, options = {}) {
  /** @type {string[]} */
  const issues = [];
  if (/(?<!\{)\{TASK_DIR\}(?!\})/.test(templateContent)) {
    issues.push('uses `{TASK_DIR}` — must be `{{TASK_DIR}}` (double braces)');
  }

  if (
    templateUsesTerminalMark(templateContent) &&
    !templateContent.includes('## Checklist') &&
    !templateContent.includes('## Completion signal')
  ) {
    issues.push('terminal template missing `## Checklist` or `## Completion signal` section');
  }

  // The task writer generates TASK.md (ticket block, description, acceptance
  // criteria) and renders the flow template into CHECKLIST.md. A flow template
  // that still carries the old `## Task` header duplicates that block inside
  // the checklist.
  if (
    !options.roleChecklist &&
    (/^## Task\s*$/m.test(templateContent) || /^TASK_DIR:\s/m.test(templateContent))
  ) {
    issues.push(
      'carries a `## Task` block or `TASK_DIR:` line — the task writer generates TASK.md; keep only the checklist',
    );
  }

  const scope = templateBodyScope(templateContent);
  const steps = [...scope.matchAll(/\*\*(\d+)\./g)].map((match) => match[1]);
  const duplicateSteps = [...new Set(steps.filter((step, index) => steps.indexOf(step) !== index))];
  if (duplicateSteps.length > 0) {
    issues.push(`duplicate checklist step number(s): ${duplicateSteps.join(', ')}`);
  }

  return issues;
}

// Review flows judge recorded evidence; QA registers its packages in qa-result.json.
const PROOF_SELECTION_EXEMPT_FLOWS = new Set(['review', 'review-pr', 'qa']);
const RUNS_RECIPE_PROOF =
  /RECIPE_TASK_DIR|artifacts\/recipe-runs\/|\brecipe run\b|task-bound recipe proof|\b(?:re)?run\b[^.\n]{0,60}\b(?:recipes?|proof)\b/i;
// A clause that forbids or only diagnoses proof runs none.
const NO_TASK_PROOF = /\b(?:do not|don't|never|must not|no longer)\b/i;
// An unbound diagnostic run records no task attempt wherever the flag sits.
const UNBOUND_RUN =
  /--unbound|-u RECIPE_TASK_DIR\b(?=.*-u FARMSLOT_TASK_DIR\b)|-u FARMSLOT_TASK_DIR\b(?=.*-u RECIPE_TASK_DIR\b)/;

/**
 * A template that runs recipe proof names the attempt the task claims: the selection in
 * `artifacts/latest-valid-recipe-run.json` (ADR-062). Completion refuses attempts nothing
 * selects; a root evidence-manifest.json stays optional.
 * @param {string} templateContent
 * @param {string} flowType
 */
function lintWorkerTemplateProofSelection(templateContent, flowType) {
  // A flow variant (`qa.site-build`, `qa-site-build`) follows its flow.
  const flow = /^qa[.-]/.test(flowType) ? 'qa' : flowType;
  if (PROOF_SELECTION_EXEMPT_FLOWS.has(flow)) return [];
  // A template with its own designed proof layout opts out by name, with its reason.
  if (/<!--\s*proof-selection:\s*exempt\s*\(\s*\S[^)]*\)\s*-->/.test(templateContent)) return [];
  // A negation counts only when it comes before the run instruction in its clause
  // ("Do not run recipes"), not after it ("Run the recipe and do not use manual checks").
  const runsProof = templateContent.split(/\n|(?<!\b(?:e\.g|i\.e))[.;](?=\s)/).some((clause) => {
    const run = clause.match(RUNS_RECIPE_PROOF);
    return (
      run !== null &&
      !UNBOUND_RUN.test(clause) &&
      !NO_TASK_PROOF.test(clause.slice(0, (run.index ?? 0) + run[0].length))
    );
  });
  if (!runsProof || templateContent.includes('artifacts/latest-valid-recipe-run.json')) return [];
  return [
    'runs recipe proof but does not name the selected proof attempt (`artifacts/latest-valid-recipe-run.json`)',
  ];
}

function lintWorkerTemplateAgainstContract(templateContent, contract) {
  /** @type {string[]} */
  const issues = [];
  if (!templateUsesTerminalMark(templateContent)) {
    // Omitting `./mark` entirely is only acceptable when the resolved contract
    // does not require a terminal signal (e.g. pr-complete interactive).
    if (contract.requireSignal) {
      issues.push(
        'requireSignal is true but template has no terminal `./mark` or mark-checklist-step command',
      );
    }
    return issues;
  }

  const commands = templateTerminalCommands(templateContent);
  const commandSet = new Set(commands.length > 0 ? commands : ['complete']);
  for (const command of commandSet) {
    const spec = contract.commands[/** @type {WorkerTerminalCommand} */ (command)];
    if (!spec) continue;
    for (const artifactPath of spec.artifacts) {
      const reviewerFeedbackBinding =
        artifactPath === 'artifacts/review-feedback.md' &&
        templateContent.includes('{{REVIEW_FEEDBACK}}');
      if (!templateContent.includes(artifactPath) && !reviewerFeedbackBinding) {
        issues.push(
          `missing checklist/reference to required artifact \`${artifactPath}\` for \`${command}\``,
        );
      }
    }
  }

  return issues;
}

const DETERMINISTIC_REFERENCE = /\[DETERMINISTIC:\s*([A-Za-z_][A-Za-z0-9_.]*)\s*\]/;

/** Resolve the logical manifest requirement through the existing retained selection. */
function resolveWorkerTerminalArtifactPath(taskDir, relPath, recordedEvidenceContractVersion = 1) {
  if (relPath !== 'artifacts/evidence-manifest.json') return relPath;
  if (!fs.existsSync(path.join(taskDir, 'artifacts/latest-valid-recipe-run.json'))) return relPath;
  const { readRecipeAttemptSelection } = require('./retained-recipe-attempt.cjs');
  const pointer = readRecipeAttemptSelection(taskDir);
  if (!pointer) throw new Error('Invalid retained recipe attempt selection.');
  const selected = `artifacts/${pointer.relativeArtifactRoot}/evidence-manifest.json`;
  if (recordedEvidenceContractVersion !== 0 && recordedEvidenceContractVersion !== 1)
    throw new Error('Unsupported recorded evidence contract.');
  if (recordedEvidenceContractVersion === 0 && !fs.existsSync(path.resolve(taskDir, selected)))
    return relPath;
  return selected;
}

function deterministicDeclarations(markdown, checklist) {
  return enumerateChecklistCheckboxes(markdown).flatMap((item) => {
    const match = item.rawLabel.match(DETERMINISTIC_REFERENCE);
    if (!match && item.rawLabel.includes('[DETERMINISTIC')) {
      throw new Error(`Invalid deterministic declaration in ${checklist} step ${item.stepNumber}`);
    }
    return match ? [{ checklist, stepNumber: item.stepNumber, reference: match[1] }] : [];
  });
}

function freezeDeterministicChecks(contract, markdown, checklist, commands = {}) {
  const steps = deterministicDeclarations(markdown, checklist).map((step) => {
    const command = commands[step.reference]?.trim();
    if (!command)
      throw new Error(
        `Deterministic step ${step.stepNumber}: ${step.reference} requires a configured command`,
      );
    return { ...step, command };
  });
  return steps.length ? { ...contract, deterministicChecks: steps } : contract;
}

function readOptionalJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

function deterministicContract(taskDir, checklist) {
  // One reader for the frozen contract, shared with the mark engine and the
  // order checks so their idea of "this checklist's contract" cannot drift.
  return readFrozenTerminalContract(taskDir, checklist) ?? {};
}

function recordedDeterministicSteps(taskDir, checklist) {
  const contract = deterministicContract(taskDir, checklist);
  const frozen = (contract.deterministicChecks ?? []).filter(
    (step) => step.checklist === checklist,
  );
  const file = path.join(taskDir, checklist);
  const actual = fs.existsSync(file)
    ? deterministicDeclarations(fs.readFileSync(file, 'utf8'), checklist)
    : [];
  const steps = [...frozen];
  for (const step of actual) {
    if (
      !steps.some(
        (candidate) =>
          candidate.stepNumber === step.stepNumber && candidate.reference === step.reference,
      )
    ) {
      steps.push({ ...step, command: null });
    }
  }
  return steps;
}

/** Node-link stages task transfers here inside the checkout; untracked, it is never source. */
const NODE_LINK_STAGING = '.node-link-staging/';

function deterministicInputHash(checkout, taskDir) {
  // `--exclude` applies to untracked files only: a tracked file under that path still counts.
  const exclude = ['--exclude-standard', `--exclude=/${NODE_LINK_STAGING}`];
  const result = spawnSync('git', ['ls-files', '-z', '--cached', '--others', ...exclude], {
    cwd: checkout,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
  if (result.status !== 0)
    throw new Error('Cannot enumerate publishable inputs for deterministic checks');
  const indexed = spawnSync('git', ['ls-files', '--stage', '-z'], {
    cwd: checkout,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
  if (indexed.status !== 0)
    throw new Error('Cannot enumerate tracked submodules for deterministic checks');
  const gitlinks = new Map();
  for (const entry of indexed.stdout.split('\0').filter(Boolean)) {
    const tab = entry.indexOf('\t');
    const [mode, commit, stage] = entry.slice(0, tab).split(' ');
    if (mode !== '160000') continue;
    const name = entry.slice(tab + 1);
    if (stage !== '0') throw new Error(`Resolve submodule conflict ${name} before CI parity`);
    gitlinks.set(name, commit);
  }
  const hash = createHash('sha256');
  const task = fs.realpathSync(taskDir);
  for (const name of [...new Set(result.stdout.split('\0').filter(Boolean))].sort()) {
    const file = path.join(checkout, name);
    if (file === task || file.startsWith(task + path.sep)) continue;
    let stat;
    try {
      stat = fs.lstatSync(file);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    if (gitlinks.has(name)) {
      let commit = gitlinks.get(name);
      if (stat) {
        if (!stat.isDirectory()) throw new Error(`Tracked submodule ${name} is not a directory`);
        const top = spawnSync('git', ['-C', file, 'rev-parse', '--show-toplevel'], {
          encoding: 'utf8',
        });
        if (top.status !== 0) throw new Error(`Cannot inspect tracked submodule ${name}`);
        // Uninitialized submodule directories resolve to the parent checkout.
        if (fs.realpathSync(top.stdout.trim()) === fs.realpathSync(file)) {
          const head = spawnSync('git', ['-C', file, 'rev-parse', 'HEAD'], { encoding: 'utf8' });
          const dirty = spawnSync(
            'git',
            [
              '-C',
              file,
              'status',
              '--porcelain=v1',
              '--untracked-files=all',
              '--ignore-submodules=none',
            ],
            { encoding: 'utf8' },
          );
          if (head.status !== 0 || dirty.status !== 0)
            throw new Error(`Cannot fingerprint tracked submodule ${name}`);
          if (dirty.stdout.trim())
            throw new Error(
              `Submodule ${name} has uncommitted work; commit its changes, then rerun CI parity`,
            );
          commit = head.stdout.trim();
        }
      }
      hash.update(name + '\0gitlink\0' + commit + '\0');
      continue;
    }
    if (!stat) continue;
    hash.update(name + '\0');
    hash.update(String(stat.mode & 0o777) + '\0');
    if (stat.isSymbolicLink()) hash.update(fs.readlinkSync(file));
    else if (stat.isFile()) hash.update(fs.readFileSync(file));
    else throw new Error(`Cannot fingerprint publishable input ${name}`);
    hash.update('\0');
  }
  return hash.digest('hex');
}

function deterministicReceiptPath(taskDir, step) {
  return path.join(
    taskDir,
    'artifacts',
    'deterministic-checks',
    step.checklist,
    `${step.stepNumber}.json`,
  );
}

function logHash(file) {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

// False when the step declares no deterministic check; throws when the check fails.
function executeDeterministicStep(taskDir, checklist, stepNumber) {
  const step = recordedDeterministicSteps(taskDir, checklist).find(
    (item) => item.stepNumber === stepNumber,
  );
  if (!step) return false;
  if (!step.command)
    throw new Error(
      `Deterministic step ${stepNumber}: ${step.reference} has no frozen command; initialize the task again`,
    );
  const checkout = deterministicCheckout(taskDir);
  const inputHash = deterministicInputHash(checkout, taskDir);
  const previous = readDeterministicChecks(taskDir, checklist, { inputHash }).find(
    (check) => check.stepNumber === stepNumber,
  );
  if (previous?.status === 'passed') {
    console.log(
      `Deterministic step ${stepNumber} reuses its passing receipt. Log: ${previous.logPath}`,
    );
    return true;
  }
  const logPath = path.posix.join(
    'artifacts',
    'deterministic-checks',
    checklist,
    `${stepNumber}-${randomUUID()}.log`,
  );
  const logFile = path.join(taskDir, logPath);
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  const receiptFile = deterministicReceiptPath(taskDir, step);
  const orphan = orphanedCiBaseRef(taskDir, checklist, step.command);
  const receipt = {
    schemaVersion: 1,
    ...step,
    ...(orphan ? { orphanedBaseRefBypassed: orphan.ref } : {}),
    inputHash,
    startedAt: new Date().toISOString(),
    finishedAt: null,
    status: 'running',
    exitCode: null,
    logPath,
  };
  atomicWrite(receiptFile, JSON.stringify(receipt, null, 2) + '\n');
  const fd = fs.openSync(logFile, 'wx', 0o644);
  let result;
  try {
    if (orphan) fs.writeSync(fd, orphan.note);
    result = spawnSync('bash', ['-c', orphan?.command ?? step.command], {
      cwd: checkout,
      env: orphan?.env ?? process.env,
      stdio: ['ignore', fd, fd],
    });
  } finally {
    fs.closeSync(fd);
  }
  const afterHash = deterministicInputHash(checkout, taskDir);
  const passed = result.status === 0 && inputHash === afterHash;
  const completed = {
    ...receipt,
    finishedAt: new Date().toISOString(),
    status: result.signal ? 'interrupted' : passed ? 'passed' : 'failed',
    exitCode: result.status,
    signal: result.signal ?? null,
    logHash: logHash(logFile),
  };
  atomicWrite(receiptFile, JSON.stringify(completed, null, 2) + '\n');
  if (!passed)
    throw new Error(
      `Deterministic step ${stepNumber} failed${inputHash !== afterHash ? ': command changed publishable inputs' : ` with exit ${result.status ?? result.signal ?? 'unknown'}`}. See ${logPath}`,
    );
  console.log(`Deterministic step ${stepNumber} passed, exit 0. Log: ${logPath}`);
  return true;
}

function readDeterministicChecks(taskDir, checklist, options = {}) {
  if (checklist === undefined) {
    const target = resolveChecklistTarget(taskDir).checklist;
    const contract = deterministicContract(taskDir, target);
    const sources = [
      ...new Set([target, ...(contract.deterministicChecks ?? []).map((step) => step.checklist)]),
    ];
    const hasSteps = sources.some(
      (source) => recordedDeterministicSteps(taskDir, source).length > 0,
    );
    if (!hasSteps) return [];
    const inputHash =
      options.inputHash ?? deterministicInputHash(deterministicCheckout(taskDir), taskDir);
    return sources.flatMap((source) => readDeterministicChecks(taskDir, source, { inputHash }));
  }
  const steps = recordedDeterministicSteps(taskDir, checklist);
  if (!steps.length) return [];
  const inputHash =
    options.inputHash ?? deterministicInputHash(deterministicCheckout(taskDir), taskDir);
  return steps.map((step) => {
    let receipt;
    let error;
    try {
      receipt = readOptionalJson(deterministicReceiptPath(taskDir, step));
    } catch (cause) {
      error = `Invalid execution receipt: ${cause.message}`;
    }
    let status = error ? 'failed' : receipt ? receipt.status : 'missing';
    let message = error ?? (receipt ? '' : 'Execution receipt is missing');
    // The effective scope is part of a role-fix receipt's identity (a rebase can orphan its base).
    const orphan = receipt && step.command && orphanedCiBaseRef(taskDir, checklist, step.command);
    if (receipt) {
      if (
        (receipt.orphanedBaseRefBypassed ?? null) !== (orphan?.ref ?? null) ||
        receipt.schemaVersion !== 1 ||
        receipt.checklist !== checklist ||
        receipt.stepNumber !== step.stepNumber ||
        receipt.command !== step.command ||
        receipt.reference !== step.reference ||
        receipt.inputHash !== inputHash
      ) {
        status = 'stale';
        message = 'Command, base ref ancestry or publishable inputs changed; rerun this mark step';
      } else if (receipt.status !== 'passed' || receipt.exitCode !== 0 || !receipt.finishedAt) {
        status =
          receipt.status === 'interrupted' || receipt.status === 'running'
            ? 'interrupted'
            : 'failed';
        message = `Command did not pass, exit ${receipt.exitCode ?? 'unavailable'}`;
      } else {
        const logFile =
          typeof receipt.logPath === 'string' ? path.resolve(taskDir, receipt.logPath) : '';
        if (
          !logFile.startsWith(
            path.resolve(taskDir, 'artifacts', 'deterministic-checks') + path.sep,
          ) ||
          !fs.existsSync(logFile) ||
          receipt.logHash !== logHash(logFile)
        ) {
          status = 'failed';
          message = 'Execution log is missing or changed';
        }
      }
    }
    if (!step.command) {
      status = 'missing';
      message = 'Declared command is missing from the frozen task contract';
    }
    if (status === 'passed' && orphan) {
      message = `Pre-rebase FARMSLOT_CI_BASE_REF ${orphan.ref.slice(0, 12)} was orphaned; ran unscoped check`;
    }
    return {
      ...step,
      ...(status === 'passed' && orphan ? { command: orphan.command } : {}),
      status,
      exitCode: receipt?.exitCode ?? null,
      logPath: receipt?.logPath ?? null,
      inputHash,
      message,
    };
  });
}

function isMissingLocalCheck(check) {
  return (
    check.reference === 'ci.local_check' && Boolean(check.command) && check.status === 'missing'
  );
}

function assertNoChangeCheckout(taskDir, base) {
  const checkout = deterministicCheckout(taskDir);
  if (base !== undefined) {
    if (!base) throw new Error('No-change CI waiver requires the recorded dispatch baseline');
    const head = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: checkout, encoding: 'utf8' });
    if (head.status !== 0 || head.stdout.trim() !== base)
      throw new Error('No-change CI waiver requires HEAD to match the recorded dispatch baseline');
  }
  const relativeTask = path.relative(checkout, fs.realpathSync(taskDir));
  const status = spawnSync(
    'git',
    [
      '--no-optional-locks',
      'status',
      '--porcelain=v1',
      '--untracked-files=all',
      '--ignore-submodules=none',
      '--',
      '.',
      ...(relativeTask && !relativeTask.startsWith('../') && relativeTask !== '..'
        ? [`:(exclude,literal)${relativeTask}`]
        : []),
    ],
    { cwd: checkout, encoding: 'utf8' },
  );
  const changes = (status.stdout ?? '')
    .split('\n')
    .filter((line) => line && !line.startsWith(`?? ${NODE_LINK_STAGING}`));
  if (status.status !== 0 || changes.length)
    throw new Error('No-change CI waiver requires a checkout without uncommitted source changes');
}

function evaluateDeterministicChecks(taskDir, checklist, options = {}) {
  const checks = readDeterministicChecks(taskDir, checklist);
  const waive = options.noChange === true && checks.some(isMissingLocalCheck);
  if (waive) assertNoChangeCheckout(taskDir, options.baseSha);
  const issues = checks
    .filter((step) => step.status !== 'passed' && !(waive && isMissingLocalCheck(step)))
    .map(
      (step) =>
        `${step.checklist} step ${step.stepNumber} (${step.reference}): ${step.message || step.status}`,
    );
  return { checks, issues };
}

function deterministicContractIssues(taskDir, checklist) {
  return evaluateDeterministicChecks(taskDir, checklist).issues;
}

const deterministicChecks = {
  outputPrefix: 'TASK_DETERMINISTIC_CHECKS ',
  declarations: deterministicDeclarations,
  freeze: freezeDeterministicChecks,
  execute: executeDeterministicStep,
  read: readDeterministicChecks,
  issues: deterministicContractIssues,
  evaluate: evaluateDeterministicChecks,
  isMissingLocalCheck,
};

/** Written by the scripted runner beside SIGNAL.json; the only proof a command run gives. */
const SCRIPTED_COMMAND_RESULT = 'artifacts/scripted-command-result.json';

/** Only a frozen gateway contract for a scripted command run selects command-result completion. */
function isScriptedCommandContract(contract) {
  return contract?.scriptedCommand?.result === SCRIPTED_COMMAND_RESULT;
}

/** Only a frozen gateway QA contract selects measurement completion. */
function isProofMeasurementContract(contract) {
  return contract?.flowType === 'qa' && contract.proofMeasurement === true;
}

/** The root policy also lets its static judge inspect unfinished worker subtasks. */
function isProofMeasurementTask(taskDir) {
  const file = path.join(taskDir, 'inputs/worker-terminal-contract.json');
  try {
    return isProofMeasurementContract(JSON.parse(fs.readFileSync(file, 'utf8')));
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

module.exports = {
  TERMINAL_COMMANDS,
  SCRIPTED_COMMAND_RESULT,
  isScriptedCommandContract,
  isProofMeasurementContract,
  isProofMeasurementTask,
  BUILTIN_FLOW_COMMANDS,
  resolveWorkerTerminalContract,
  lintWorkerTemplateAgainstContract,
  lintWorkerTemplateStructure,
  lintWorkerTemplateProofSelection,
  templateUsesTerminalMark,
  templateTerminalCommands,
  templateBodyScope,
  expandedArtifactsForCommand,
  shouldAssertRecipeAttemptSelected,
  shouldEnforceRecipeContract,
  resolveWorkerTerminalArtifactPath,
  deterministicChecks,
};
