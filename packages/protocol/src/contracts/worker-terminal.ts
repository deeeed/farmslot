export type WorkerTerminalCommand = 'complete' | 'no-change' | 'blocked';

export interface WorkerTerminalCommandSpec {
  report?: string;
  artifacts: string[];
}

export interface WorkerTerminalWhenPresentRule {
  path: string;
  alsoRequire: string[];
  requireRecipeQuality?: boolean;
  requireRecipeCoverage?: boolean;
}

/**
 * Acceptance-ledger rules for a terminal mark (ADR-060).
 *
 * `require` is the opt-in: only a project that declares it makes a missing or
 * incomplete ledger block `complete`. It defaults to false because a template
 * that has not adopted `farmslot-agent ac` writes no ledger, and enforcing it
 * there would fail every run whose ticket happens to carry criteria. The ledger
 * is still watched, projected and preferred for coverage without it.
 *
 * In a frozen contract, an explicit `require: false` waives the ledger. Only the resolver's
 * `noRecipes` option (an eval trial with `recipeLibraries: []`) writes it; a project's own
 * `false` is dropped and waives nothing.
 *
 * `allowWeak` lets a flow finish with `weak` or `missing` verdicts; every
 * criterion still needs one.
 */
export interface WorkerTerminalAcceptanceRules {
  require?: boolean;
  allowWeak?: boolean;
  /** Require this task's proof instead of eligible parent-run acceptance. */
  requireFresh?: boolean;
}

export interface WorkerTerminalProjectConfig {
  requireSignal?: boolean;
  acceptance?: WorkerTerminalAcceptanceRules;
  complete?: WorkerTerminalCommandSpec;
  'no-change'?: WorkerTerminalCommandSpec;
  blocked?: WorkerTerminalCommandSpec;
  flows?: Record<
    string,
    Partial<Record<WorkerTerminalCommand, WorkerTerminalCommandSpec>> & {
      acceptance?: WorkerTerminalAcceptanceRules;
    }
  >;
  whenPresent?: WorkerTerminalWhenPresentRule[];
}

export interface WorkerTerminalContractDocument {
  /** Capability-checked at task init; revisions leave this base document immutable. */
  acceptanceContractVersion?: 1;
  /** Role checklists inherit policy from the immutable root contract. */
  acceptanceParentContract?: 'inputs/worker-terminal-contract.json';
  inheritedAcceptanceCriteria?: string[];
  /** Gateway-derived completion destination; never a project/worker waiver. */
  claimReviewGate?: boolean;
  /** Gateway-derived: the run's gate has a publication code review that can check `review` claims. */
  publicationReview?: boolean;
  /** Projection of the gateway-owned run contract, never a project/worker option. */
  recordedEvidenceContractVersion?: number;
  /** Gateway-owned proof trial completion records outcomes without requiring a passing verdict. */
  proofMeasurement?: true;
  /** Gateway-owned: a lead session settles this run (ADR-088), so it owes no proof files. */
  leadSettles?: true;
  /** Gateway-owned: a scripted command run has no worker; its proof is the command's result record. */
  scriptedCommand?: { result: 'artifacts/scripted-command-result.json' };
  schemaVersion: 1;
  flowType: string;
  mode?: string;
  requireSignal: boolean;
  /** Present only when the project declares acceptance rules. */
  acceptance?: WorkerTerminalAcceptanceRules;
  commands: Record<WorkerTerminalCommand, WorkerTerminalCommandSpec>;
  whenPresent: WorkerTerminalWhenPresentRule[];
  resolvedAt: string;
  source: 'builtin' | 'project';
  /** Commands frozen when this execution checklist is initialized, ADR-064. */
  deterministicChecks?: Array<{
    checklist: string;
    stepNumber: number;
    reference: string;
    command: string;
  }>;
  /**
   * Proof artifacts frozen when this execution checklist is initialized: the
   * evidence a step claims, declared on its row as `[PROOF: artifacts/...]`.
   * A step without a declaration keeps its prior behaviour, so a template that
   * has not adopted the marker is unaffected.
   */
  proofArtifacts?: Array<{ checklist: string; stepNumber: number; path: string }>;
  /**
   * Steps the template declared optional, frozen from `[OPTIONAL: <when>]` on the
   * step title. Only these may be skipped, and only through
   * `./mark N --skip "<reason>"`, which records the reason in the ledger. Every
   * other step must be checked in order.
   */
  optionalSteps?: Array<{ checklist: string; stepNumber: number; when: string }>;
  /**
   * Gateway-derived: no person answers a refusal on this run, so a refused
   * completion must end it rather than wait. Set for a blind eval trial with
   * review disabled (`engineState.evalExperiment.review === false`), where the
   * batch is unattended and a parked refusal is a lost trial.
   */
  unattendedCompletion?: boolean;
  /**
   * Gateway-derived: the run's output is its uncommitted working tree (a blind eval trial), so recipe
   * evidence recorded on a dirty tree at HEAD is current rather than stale.
   */
  uncommittedOutput?: boolean;
}

/** Shared gate projection of a task-owned command execution receipt. */
export interface DeterministicChecklistCheck {
  checklist: string;
  stepNumber: number;
  reference: string;
  command: string | null;
  status: 'passed' | 'failed' | 'missing' | 'stale' | 'interrupted';
  exitCode: number | null;
  logPath: string | null;
  inputHash: string;
  message: string;
}

export const WORKER_TERMINAL_CONTRACT_INPUT = 'inputs/worker-terminal-contract.json';
