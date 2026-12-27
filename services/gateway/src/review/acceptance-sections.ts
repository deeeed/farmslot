import {
  ACCEPTANCE_STATUS_ARTIFACT,
  type AcceptanceStatusLedger,
  type Run,
  selectsNoRecipes,
  ticketCriteriaAsRegistered,
} from '@farmslot/protocol';

import { evalReviewJudgeSection } from '../evals/review-task.js';
import { ledgerFromArtifactText } from '../tasks/acceptance-status.js';

const NO_RECIPE_REVIEW_NOTE = `## No-recipe trial

This trial intentionally runs without \`mm-harness\` or recipe tooling. Do not report missing \`mm-harness\` runs, recipes, recipe traces or \`acceptance-status.json\` as findings, whatever the rest of this review asks for. Judge the acceptance criteria on code correctness, tests, regressions and the behavioral evidence the run does have.`;

/**
 * What the reviewer checks about the run's acceptance criteria: the cited proof of each one, and
 * the `review` criteria no recipe proves (ADR-062 Amendment 18), as the gate's ledger reader
 * accepts them. A run without registered criteria has neither. A failed read fails the launch:
 * the gate would otherwise count a pass for criteria nobody was shown. A no-recipe trial has no
 * trace to cite, so its reviewer is told that instead.
 */
export async function acceptanceSections(
  readTaskFile: (relativePath: string) => Promise<string | null>,
  run: Run,
): Promise<string> {
  // A review trial is judged on its findings; it proves nothing about the change it read.
  if (run.engineState?.evalExperiment?.blind?.reviewInput) return evalReviewJudgeSection(run);
  if (selectsNoRecipes(run.engineState?.evalExperiment)) return NO_RECIPE_REVIEW_NOTE;
  if (
    !ticketCriteriaAsRegistered(
      run.ticketData?.acceptanceCriteria ?? [],
      run.acceptanceRegistration,
    ).length
  )
    return '';
  const ledger = ledgerFromArtifactText(await readTaskFile(ACCEPTANCE_STATUS_ARTIFACT));
  return [proofCitationSection(ledger), reviewCriteriaSection(ledger)].filter(Boolean).join('\n\n');
}

/** Each criterion's claimed proof must be one the reviewer can point at in the trace. */
function proofCitationSection(ledger: AcceptanceStatusLedger | null): string {
  const proved = ledger?.criteria.filter((row) => row.proofMode !== 'review') ?? [];
  return [
    '## Acceptance proof citations',
    '',
    'For every acceptance criterion the run reports as proven or awaiting review, open the recorded `trace.json` and cite the entry that proves it: node id, action, and the observed value compared with the criterion text. Apart from criteria checked in this review, report each of these as a `major` finding:',
    '',
    '- No executed trace entry supports the criterion, or the one cited checks something else.',
    '- The assertion is a proxy: `app.status` or another liveness check, or a field that only exists, such as `hasTotals`, where the criterion names a value or behavior.',
    '- A criterion about app behavior rests on Jest or another test suite (`tests_only`), or on a shell command, because the live path failed, and the report does not record it as unverified with the real blocker.',
    '- The proof mode was changed to `state` after a visual or mixed proof failed.',
    '',
    'A criterion about the tests themselves may rest on `tests_only`. An honest unverified criterion with its blocker is not a proof defect; judge whether the change can ship without it.',
    ...(proved.length
      ? [
          '',
          'Recorded by the engine:',
          '',
          ...proved.map(
            (row) =>
              `- ${row.id}: ${row.verdict}, evidence class ${row.evidenceClass ?? 'not recorded'}, nodes ${row.recipeNodes.join(', ') || 'none'}`,
          ),
        ]
      : []),
  ].join('\n');
}

function reviewCriteriaSection(ledger: AcceptanceStatusLedger | null): string {
  const criteria = ledger?.criteria.filter((row) => row.proofMode === 'review') ?? [];
  if (!criteria.length) return '';
  return [
    '## Criteria checked in this review',
    '',
    'These acceptance criteria are checked by this code review, not by the recipe. They apply to the whole change at the current head, including on a continuation review. Report each unmet criterion as a finding; only a new commit clears a finding.',
    '',
    ...criteria.map((row) => `- ${row.id}: ${row.text}`),
  ].join('\n');
}
