import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

/**
 * Moves every review row receipt in a task's signal back, as if the reviewer spent that long on
 * the next row. A review row checked within 2s of the previous one is refused (agent-runtime
 * review-row-marks.cjs), so a test that marks rows back to back ages them instead of waiting.
 */
export async function ageReviewReceipts(
  taskDir: string,
  signal = 'SIGNAL.json',
  ms = 10_000,
): Promise<void> {
  const file = path.join(taskDir, signal);
  const ledger = JSON.parse(await readFile(file, 'utf8')) as {
    checklistTiming?: { events?: Array<{ checkedAt: string }> };
  };
  for (const event of ledger.checklistTiming?.events ?? [])
    event.checkedAt = new Date(Date.parse(event.checkedAt) - ms).toISOString();
  await writeFile(file, JSON.stringify(ledger));
}
