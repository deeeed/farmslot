/**
 * Runs whose close is changing their checkout in THIS process. A forced slot release would hand
 * the checkout to another run between two Git commands, so it is refused until the close is done.
 * In memory like the archive fence: a restart ends the close, and its retry checks the slot again.
 */
const settling = new Set<string>();

export async function withCheckoutFence<T>(runId: string, settle: () => Promise<T>): Promise<T> {
  settling.add(runId);
  try {
    return await settle();
  } finally {
    settling.delete(runId);
  }
}

export function isCheckoutFenced(runId: string): boolean {
  return settling.has(runId);
}
