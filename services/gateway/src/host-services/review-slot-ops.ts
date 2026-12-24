// Typed host-service boundary for reading review-fix files on local or remote slots.
import type { SlotVars } from '../core/config.js';
import { execOnSlot } from '../core/exec.js';
import { shellQuote } from '../core/tmux.js';

async function readOptionalReviewSlotFile(
  vars: SlotVars,
  filePath: string,
  errorLabel: string,
): Promise<string | null> {
  const result = await execOnSlot(
    vars,
    `if [ -f ${shellQuote(filePath)} ]; then cat ${shellQuote(filePath)}; else exit 44; fi`,
  );
  if (result.exitCode === 44) return null;
  if (result.exitCode !== 0) {
    throw new Error(
      `Failed to read ${errorLabel}: ${result.stderr || result.stdout || `exit ${result.exitCode}`}`,
    );
  }
  return result.stdout.trim();
}

/** Reviewer feedback files as one text. An absent file adds nothing; an unreadable one throws. */
export async function readReviewFeedbackFiles(
  vars: SlotVars,
  filePaths: readonly string[],
): Promise<string> {
  const read = filePaths
    .map(shellQuote)
    .map((file) => `{ [ ! -e ${file} ] || cat ${file}; }`)
    .join(' && ');
  const { exitCode, stdout, stderr } = await execOnSlot(vars, read);
  if (exitCode !== 0)
    throw new Error(`The reviewer's feedback could not be read: ${stderr.trim()}`);
  return stdout;
}

/** Read a materialized REVIEW-FIX.md checklist file on the slot, or null if absent. */
export async function readReviewFixChecklistFile(
  vars: SlotVars,
  checklistPath: string,
): Promise<string | null> {
  return readOptionalReviewSlotFile(vars, checklistPath, 'review fix findings');
}

/** Read a REVIEW-FIX-SIGNAL.json file on the slot, or null if absent. */
export async function readReviewFixSignalFile(
  vars: SlotVars,
  signalPath: string,
): Promise<string | null> {
  return readOptionalReviewSlotFile(vars, signalPath, 'review fix signal');
}
