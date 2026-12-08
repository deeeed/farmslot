import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

import {
  ACCEPTANCE_STATUS_ARTIFACT,
  acceptanceCriteriaMatch,
  INHERITED_ACCEPTANCE_INPUT,
  type InheritedAcceptanceProvenance,
  isRecord,
  type ReadyGatePrPackage,
  registeredAcceptanceCriteria,
  type Run,
  type TaskInheritedAcceptanceReference,
  ticketCriteriaAsRegistered,
  WORKER_TERMINAL_CONTRACT_INPUT,
} from '@farmslot/protocol';

import {
  getOrchestratorTaskRoot,
  loadProjectVars,
  resolveProjectTaskDirName,
  resolveTaskRelDir,
  type SlotVars,
} from '../core/config.js';
import { lazyImport } from '../core/lazy-import.js';
import { slotWriteFiles } from '../core/slot-io.js';
import { reviewPRIdentity } from '../review/session-mode.js';
import { assessRecordedAcceptance } from '../run-engine/acceptance-proof.js';
import { readVisualReviewPolicy } from '../run-engine/claim-reviews.js';
import { codeReviewCertifiesPackage } from '../run-engine/gate-policy.js';
import type { GateAcceptanceRead } from '../run-engine/gate-prerequisites.js';
import { readGateRecordedEvidenceSources } from '../run-engine/recorded-evidence-sources.js';
import { getAllRunsWithArchived, getRunWithArchived } from '../runs/store.js';
import { readFrozenWorkerTerminalContractForRun } from '../tasks/worker-terminal-contract.js';

import {
  resolveSelectedEvidenceRef,
  sha256Text,
  verifyReadyGatePackageHash,
  verifyReadyGateSelectedEvidenceFiles,
} from './ready-gate-package.js';
import {
  readOptionalRetainedRunText,
  readRetainedRunText,
  retainedTaskActionInputs,
} from './retained-artifacts.js';
import { taskActionInputReferences } from './task-action-inputs.js';

// Tests mock the gate prerequisites module.
const loadGatePrerequisites = lazyImport(() => import('../run-engine/gate-prerequisites.js'));

export interface InheritedAcceptanceCandidate {
  run: Run;
  prPackage: ReadyGatePrPackage;
  provenance: InheritedAcceptanceProvenance;
}

export interface InheritedAcceptanceSource extends InheritedAcceptanceCandidate {
  acceptance: GateAcceptanceRead;
}

const MAX_INHERITED_ANCESTOR_HOPS = 16;

async function childAllowsInheritedAcceptance(run: Run): Promise<boolean> {
  const contractText = run.artifactBundle
    ? await readRetainedRunText(run, WORKER_TERMINAL_CONTRACT_INPUT)
    : await readFrozenWorkerTerminalContractForRun(run);
  if (!contractText) return false;
  const contract: unknown = JSON.parse(contractText);
  return !(
    isRecord(contract) &&
    isRecord(contract.acceptance) &&
    contract.acceptance.requireFresh === true
  );
}

async function collectInheritedAncestorCandidates(
  run: Run,
  childPr: { repository: string; prNumber: number },
): Promise<Run[]> {
  if (run.parentRunId) {
    const seen = new Set<string>([run.id]);
    const ancestors: Run[] = [];
    let cursorId: string | null | undefined = run.parentRunId;
    for (let hop = 0; hop < MAX_INHERITED_ANCESTOR_HOPS && cursorId; hop++) {
      if (seen.has(cursorId)) break;
      seen.add(cursorId);
      const ancestor = await getRunWithArchived(cursorId);
      if (!ancestor || ancestor.project !== run.project) break;
      ancestors.push(ancestor);
      cursorId = ancestor.parentRunId;
    }
    return ancestors;
  }
  const allRuns = await getAllRunsWithArchived();
  return allRuns
    .filter((candidate) => {
      if (candidate.id === run.id || candidate.project !== run.project) return false;
      if (run.familyId && candidate.familyId === run.familyId) return true;
      if (candidate.prNumber === childPr.prNumber) return true;
      const candidatePr = reviewPRIdentity(candidate, { requirePRContext: true });
      return Boolean(
        candidatePr &&
        candidatePr.prNumber === childPr.prNumber &&
        candidatePr.repository.toLowerCase() === childPr.repository.toLowerCase(),
      );
    })
    .sort((a, b) => (b.updatedAt || b.createdAt).localeCompare(a.updatedAt || a.createdAt));
}

function approvedReadyPrPackage(
  parent: Run,
  childPr: { repository: string; prNumber: number },
): ReadyGatePrPackage | null {
  const gate = parent.engineState?.publishGate;
  if (
    !gate?.approvedPackageHash ||
    gate.prNumber !== childPr.prNumber ||
    !['published_draft', 'published_ready'].includes(gate.publicationStatus ?? '') ||
    parent.prNumber !== childPr.prNumber
  )
    return null;
  const decision = parent.decisions.find(
    ({ payload, resolvedAt }) =>
      resolvedAt &&
      payload?.kind === 'ready' &&
      payload.prPackage?.packageHash === gate.approvedPackageHash,
  );
  const payload = decision?.payload;
  if (
    payload?.kind !== 'ready' ||
    !payload.prPackage?.artifactBundle ||
    payload.repo?.toLowerCase() !== childPr.repository.toLowerCase()
  )
    return null;
  return payload.prPackage;
}

async function qualifyInheritedAncestor(
  parent: Run,
  run: Run,
  childPr: { repository: string; prNumber: number },
): Promise<InheritedAcceptanceCandidate | null> {
  if (parent.project !== run.project || parent.id === run.id) return null;
  const parentPr = reviewPRIdentity(parent, { requirePRContext: true });
  if (
    !parentPr ||
    parentPr.repository.toLowerCase() !== childPr.repository.toLowerCase() ||
    parentPr.prNumber !== childPr.prNumber
  )
    return null;
  const prPackage = approvedReadyPrPackage(parent, childPr);
  if (!prPackage?.artifactBundle) return null;
  // Inheritance requires the ledger to be in the approved manifest.
  if (!resolveSelectedEvidenceRef(ACCEPTANCE_STATUS_ARTIFACT, prPackage.evidenceManifest ?? []))
    return null;
  if (!prPackage.headSha) throw new Error('Parent acceptance proof has no captured head');
  verifyReadyGatePackageHash(prPackage);
  if (!(await retainedTaskActionInputs(parent, prPackage.artifactBundle)).available) return null;
  const ledger = await readOptionalRetainedRunText(
    parent,
    ACCEPTANCE_STATUS_ARTIFACT,
    prPackage.artifactBundle,
  );
  if (ledger === undefined) return null;
  await verifyReadyGateSelectedEvidenceFiles(parent, prPackage, [ACCEPTANCE_STATUS_ARTIFACT]);
  return {
    run: { ...parent, artifactBundle: prPackage.artifactBundle },
    prPackage,
    provenance: {
      source: 'parent-run',
      parentRunId: parent.id,
      headSha: prPackage.headSha,
      ledgerHash: sha256Text(ledger),
    },
  };
}

/** Select original proof authority; the normal gate still validates every claim. */
export async function readInheritedAcceptanceCandidate(
  run: Run,
): Promise<InheritedAcceptanceCandidate | null> {
  if (run.flowType !== 'pr-complete') return null;
  if (
    !registeredAcceptanceCriteria(
      run.ticketData?.acceptanceCriteria ?? [],
      run.acceptanceRegistration,
    ).length
  )
    return null;
  const childPr = reviewPRIdentity(run, { requirePRContext: true });
  if (!childPr || !(await childAllowsInheritedAcceptance(run))) return null;
  const candidates = await collectInheritedAncestorCandidates(run, childPr);
  for (const candidate of candidates) {
    const qualified = await qualifyInheritedAncestor(candidate, run, childPr);
    if (qualified) return qualified;
  }
  return null;
}

/** Reuse the gate's canonical engine, binding and review assessment. */
export async function readInheritedAcceptanceSource(
  run: Run,
): Promise<InheritedAcceptanceSource | null> {
  const source = await readInheritedAcceptanceCandidate(run);
  if (!source) return null;
  const { readGateAcceptance } = await loadGatePrerequisites();
  const acceptance = await readGateAcceptance(source.run);
  const inputs = (await readGateRecordedEvidenceSources(source.run, source.prPackage)).map(
    ({ input }) => input,
  );
  const actionInputs = await retainedTaskActionInputs(
    source.run,
    source.prPackage.artifactBundle,
    inputs.flatMap((input) => taskActionInputReferences(input.summary)),
  );
  if (!actionInputs.available) return null;
  const assessed = assessRecordedAcceptance({
    reviewBinding: 'approved',
    run: source.run,
    acceptance,
    inputs,
    visualPolicy: await readVisualReviewPolicy(source.run),
    claimOverrideReceiptIds: source.prPackage.claimOverrideReceiptIds,
    visualJudgmentReceiptIds: source.prPackage.visualJudgmentReceiptIds,
    // The parent's recorded reviews at its approved package head.
    codeReviewCertified: codeReviewCertifiesPackage(source.run, source.prPackage),
  });
  const expected = ticketCriteriaAsRegistered(run.ticketData?.acceptanceCriteria ?? []);
  if (
    acceptance.error ||
    acceptance.issues.length ||
    assessed.reasons.length ||
    !expected.length ||
    !acceptanceCriteriaMatch(expected, assessed.acceptance.criteria) ||
    assessed.acceptance.criteria.some(
      ({ id }) =>
        assessed.acceptance.ledger?.criteria.find((criterion) => criterion.id === id)?.verdict !==
        'proven',
    )
  )
    return null;
  return { ...source, acceptance: assessed.acceptance };
}

/** Stage only already-qualified proof references before worker delivery. */
export async function stageInheritedAcceptance(run: Run, vars: SlotVars): Promise<boolean> {
  if (!run.taskFile) return false;
  const source = await readInheritedAcceptanceSource(run);
  if (!source) return false;
  const project = await loadProjectVars(run.project);
  const relative = resolveTaskRelDir(
    run.taskFile,
    getOrchestratorTaskRoot(run.project, project.projectJson),
  );
  if (relative === null) throw new Error('Inherited acceptance task directory cannot be resolved');
  const reference: TaskInheritedAcceptanceReference = {
    schemaVersion: 1,
    ...source.provenance,
    childRunId: run.id,
    project: run.project,
    criteria: source.acceptance.criteria.map(({ id, text }) => ({ id, text })),
  };
  const text = `${JSON.stringify(reference, null, 2)}\n`;
  const local = path.join(path.dirname(run.taskFile), INHERITED_ACCEPTANCE_INPUT);
  await mkdir(path.dirname(local), { recursive: true });
  await writeFile(local, text);
  await slotWriteFiles(
    vars,
    path.posix.join(vars.remoteRepo, resolveProjectTaskDirName(project.projectJson), relative),
    [{ path: INHERITED_ACCEPTANCE_INPUT, content: Buffer.from(text).toString('base64') }],
  );
  if (run.acceptanceContractVersion === 1) {
    const { syncAcceptanceExecutionContract } =
      await import('../tasks/acceptance-execution-contract.js');
    const { ownsRunTaskWrite, readSlotRow } = await import('../core/state.js');
    await syncAcceptanceExecutionContract(
      run,
      vars,
      path.posix.join(vars.remoteRepo, resolveProjectTaskDirName(project.projectJson), relative),
      path.dirname(run.taskFile),
      async () => ownsRunTaskWrite(await readSlotRow(vars.slotId), run.id),
      source.acceptance.criteria.map(({ id }) => id),
    );
  }
  return true;
}

export function inheritedAcceptanceMarkdown(proof: InheritedAcceptanceProvenance): string {
  return (
    `Acceptance proof inherited from parent run \`${proof.parentRunId}\` at head ` +
    `\`${proof.headSha}\`. Ledger SHA-256: \`${proof.ledgerHash}\`.`
  );
}
