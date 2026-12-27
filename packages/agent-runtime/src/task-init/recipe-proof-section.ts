// The TASK.md rules for proving acceptance criteria with a recipe.
import {
  normalizeAcceptanceCriteria,
  type WorkerTerminalContractDocument,
} from '@farmslot/protocol';

import { installedTaskCommands } from './runtime-command.js';

export interface AcceptanceDocumentInput {
  acceptanceCriteria: ReadonlyArray<string>;
  /** The contract waives verdicts: the worker has no recipe tooling to follow these rules with. */
  acceptanceWaived?: boolean;
}

export const acceptanceDocumentInput = (
  criteria: ReadonlyArray<string> | undefined,
  contract: Pick<WorkerTerminalContractDocument, 'acceptance'>,
): AcceptanceDocumentInput => ({
  acceptanceCriteria: criteria ?? [],
  acceptanceWaived: contract.acceptance?.require === false,
});

/** Empty without criteria, and for a contract that waives their verdicts. */
export function recipeProofSection(
  input: AcceptanceDocumentInput & { flowType: string; vars: Record<string, string> },
): string[] {
  const { vars } = input;
  const taskDir = vars.TASK_DIR;
  const shapeFeedbackEnabled =
    vars.FARM_RECIPE_SHAPE_FEEDBACK === '1' && ['dev', 'fix-bug', 'qa'].includes(input.flowType);
  if (input.acceptanceWaived || !normalizeAcceptanceCriteria(input.acceptanceCriteria).length)
    return [];
  const defaults = installedTaskCommands();
  const acceptance = vars.AC_CMD?.trim() || defaults.AC_CMD;
  const artifactCheck = vars.ARTIFACT_CHECK_CMD?.trim() || defaults.ARTIFACT_CHECK_CMD;
  return [
    '',
    '## Recipe proof + acceptance review',
    '',
    'The rules the checklist steps for proof and acceptance follow, in the order those steps reach them.',
    `Prefix every task proof invocation with \`RECIPE_TASK_DIR="$(cd "${taskDir}" && pwd)"\` in the same shell call as the configured recipe command. A separate export does not survive a later shell call. Direct host invocations must use a fresh directory under \`${taskDir}/artifacts/recipe-runs/\`; fixed or diagnostic output directories do not select task proof. Independent diagnostics must omit task binding.`,
    `Inspect registered criteria with \`${acceptance} list --task-dir "${taskDir}"\`. Declare their IDs and claims in the recipe's \`proofTargets\` and bind qualifying assertion nodes through \`proves\`. Run the recipe through the configured command and inspect its retained results. Recipe execution produces normal verdicts; never set a proven verdict by hand or edit acceptance ledger rows. Retain unresolved results. When the captured completion contract permits human review, mark complete with them: the run gate presents them to an authorized person, who may record an untestable override with a reason. Without that gate, completion still refuses.`,
    'A criterion about the change itself (diff size, revertability, commits, branch, or PR title or labels) gets proof mode `review` and no `proves` node: the code review checks it, and only a new commit clears a review finding. Anything observable in the running product keeps `state`, `visual` or `mixed`.',
    ...(shapeFeedbackEnabled
      ? [
          `After the task recipe passes, run \`${vars.RECIPE_QUALITY_FEEDBACK_CMD || defaults.RECIPE_QUALITY_FEEDBACK_CMD} --task "${taskDir}"\`. It records the advisory shape scores in \`artifacts/recipe-quality.json\`; leave a passing recipe as it is, whatever those scores say. Rerun proof only for a registered worker AC it reports missing or unproven, or for a failing proof, or record why that AC cannot be proven. Review-only claims stay separate; never add invalid proves nodes or edit quality scores by hand.`,
        ]
      : []),
    `Inspect the criteria again. When recipe.json exists, render coverage with \`${acceptance} render --task-dir "${taskDir}"\` to a temporary file, then replace \`artifacts/recipe-coverage.md\` only after a successful render. Run \`${artifactCheck} "${taskDir}" --contract "${taskDir}/inputs/worker-terminal-contract.json" --terminal complete --require-recipe-coverage-if-recipe --require-acceptance-status\` before \`mark complete\`. Missing ledgers, unrecorded criterion rows and integrity failures refuse completion. An AC awaiting review after recorded proof, and a review-mode AC, may reach the gate and still do not grant approval; a missing AC is incomplete, so run it, and only the authorized person records UNTESTABLE at the gate. Checked checklist items alone do not assess an AC.`,
  ];
}
