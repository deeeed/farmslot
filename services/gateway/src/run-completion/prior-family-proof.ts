import {
  ACCEPTANCE_STATUS_ARTIFACT,
  type AcceptanceCriterionRef,
  type AcceptanceStatusLedger,
  type PriorFamilyProof,
  type Run,
  type RunArtifactBundleRef,
  validateAcceptanceStatusLedger,
} from '@farmslot/protocol';

import { reviewPRIdentity } from '../review/session-mode.js';
import { getAllRunsWithArchived, getRunWithArchived } from '../runs/store.js';

import { readInheritedAcceptanceSource } from './inherited-acceptance.js';
import { inheritedAcceptanceView } from './inherited-acceptance-view.js';
import { readOptionalRetainedRunText } from './retained-artifacts.js';

const MAX_PRIOR_PROOF_ANCESTOR_HOPS = 16;

function candidateHeadSha(candidate: Run): string | undefined {
  for (const decision of [...candidate.decisions].reverse()) {
    if (decision.payload?.kind !== 'ready') continue;
    if (decision.payload.prPackage?.headSha) return decision.payload.prPackage.headSha;
    if (decision.payload.headSha) return decision.payload.headSha;
  }
  return candidate.releasedCheckout?.headSha ?? candidate.qaSource?.headSha;
}

function candidateBundleRefs(candidate: Run): RunArtifactBundleRef[] {
  const refs: RunArtifactBundleRef[] = [];
  const seen = new Set<string>();
  const add = (ref: RunArtifactBundleRef | undefined) => {
    if (!ref || seen.has(ref.bundleDigest)) return;
    seen.add(ref.bundleDigest);
    refs.push(ref);
  };
  for (const decision of [...candidate.decisions].reverse()) {
    if (decision.payload?.kind === 'ready') add(decision.payload.prPackage?.artifactBundle);
  }
  add(candidate.artifactBundle);
  add(candidate.output?.artifactBundle);
  return refs;
}

function parseCandidateLedger(raw: string): AcceptanceStatusLedger | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    const issues = validateAcceptanceStatusLedger(parsed);
    return issues.length === 0 ? (parsed as AcceptanceStatusLedger) : null;
  } catch {
    return null;
  }
}

async function readCandidateLedger(candidate: Run): Promise<AcceptanceStatusLedger | null> {
  for (const ref of candidateBundleRefs(candidate)) {
    try {
      const text = await readOptionalRetainedRunText(candidate, ACCEPTANCE_STATUS_ARTIFACT, ref);
      if (text !== undefined) {
        const ledger = parseCandidateLedger(text);
        if (ledger) return ledger;
      }
    } catch (error) {
      // Unreadable retained bundle on one candidate must not block checking earlier ones.
      console.warn(
        `[prior-family-proof] skipping unreadable candidate ${candidate.id}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  for (const decision of [...candidate.decisions].reverse()) {
    if (decision.payload?.kind === 'ready' && decision.payload.acceptanceStatus) {
      return decision.payload.acceptanceStatus;
    }
  }
  return null;
}

async function collectPriorProofCandidates(run: Run): Promise<Run[]> {
  const seen = new Set<string>([run.id]);
  const ordered: Run[] = [];
  let cursorId: string | null | undefined = run.parentRunId;
  for (let hop = 0; hop < MAX_PRIOR_PROOF_ANCESTOR_HOPS && cursorId; hop++) {
    if (seen.has(cursorId)) break;
    seen.add(cursorId);
    const ancestor = await getRunWithArchived(cursorId);
    if (!ancestor || ancestor.project !== run.project) break;
    ordered.push(ancestor);
    cursorId = ancestor.parentRunId;
  }
  const runPr = reviewPRIdentity(run, { requirePRContext: true });
  const familyOrPrMatches = (await getAllRunsWithArchived())
    .filter((candidate) => {
      if (seen.has(candidate.id) || candidate.project !== run.project) return false;
      if (run.familyId && candidate.familyId === run.familyId) return true;
      if (!runPr) return false;
      const candidatePr = reviewPRIdentity(candidate, { requirePRContext: true });
      return Boolean(
        candidatePr &&
        candidatePr.prNumber === runPr.prNumber &&
        candidatePr.repository.toLowerCase() === runPr.repository.toLowerCase(),
      );
    })
    .sort((a, b) => (b.updatedAt || b.createdAt).localeCompare(a.updatedAt || a.createdAt));
  return [...ordered, ...familyOrPrMatches];
}

/**
 * Read-only display hint locating an earlier run in the same ancestor chain, family, or PR
 * that recorded passing acceptance verdicts when strict publish-gate inheritance does not qualify.
 */
export async function readPriorFamilyProof(
  run: Run,
  expectedCriteriaCount = 0,
): Promise<PriorFamilyProof | null> {
  try {
    const candidates = await collectPriorProofCandidates(run);
    for (const candidate of candidates) {
      const ledger = await readCandidateLedger(candidate);
      if (!ledger?.criteria.length) continue;
      const provenCount = ledger.criteria.filter((c) => c.verdict === 'proven').length;
      if (provenCount === 0) continue;
      const headSha = candidateHeadSha(candidate);
      const hasRecipe = Boolean(
        ledger.recipeRunId ||
        ledger.criteria.some((c) => Boolean(c.recipeRunId || c.recipeNodes?.length)),
      );
      return {
        runId: candidate.id,
        ...(headSha ? { headSha } : {}),
        provenCount,
        totalCount: Math.max(expectedCriteriaCount, ledger.criteria.length),
        hasRecipe,
      };
    }
  } catch (error) {
    // Display-only hint must never disrupt task progress reads.
    console.warn(
      `[prior-family-proof] lookup failed for ${run.id}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  return null;
}

export interface AcceptanceDisplayReadState {
  criteria: AcceptanceCriterionRef[];
  ledger: AcceptanceStatusLedger | null;
  error?: string;
}

/**
 * Attach qualified inherited acceptance verdicts when eligible; otherwise attach a read-only
 * `PriorFamilyProof` hint when an earlier run in the same family/PR recorded passing verdicts.
 */
export async function enrichAcceptanceDisplayWithFamilyProof(
  run: Run,
  read: AcceptanceDisplayReadState,
): Promise<PriorFamilyProof | undefined> {
  if (!read.criteria.length) return undefined;
  let inheritedApplied = false;
  try {
    const inherited = await readInheritedAcceptanceSource(run);
    if (inherited) {
      read.ledger = inheritedAcceptanceView(inherited, read.ledger);
      inheritedApplied = Boolean(read.ledger?.criteria.some((c) => c.verdict === 'proven'));
    }
  } catch (error) {
    // This display read must preserve ordinary progress. No inherited
    // verdict is added, and completion still performs full qualification.
    read.error = [
      read.error,
      `Inherited acceptance: ${error instanceof Error ? error.message : String(error)}`,
    ]
      .filter(Boolean)
      .join('\n');
  }
  if (inheritedApplied) return undefined;
  if (read.ledger?.criteria.some((c) => c.verdict === 'proven')) return undefined;
  return (await readPriorFamilyProof(run, read.criteria.length)) ?? undefined;
}
