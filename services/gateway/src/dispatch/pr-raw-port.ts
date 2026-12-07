/**
 * Dependency-inverted port for reading raw PR state from the PR cache layer.
 * Wired by `methods/wire-domain-ports.ts` (invoked at gateway bootstrap and on
 * method facade load).
 */
export type DispatchPrRawReader = (
  repo: string,
  prNum: number,
) => Promise<{ prStateStdout: string }>;

let prRawReader: DispatchPrRawReader | null = null;

export function registerDispatchPrRawReader(
  reader: DispatchPrRawReader | null,
  options?: { onlyIfUnset?: boolean },
): void {
  if (options?.onlyIfUnset && prRawReader !== null) return;
  prRawReader = reader;
}

export function getDispatchPrRawReader(): DispatchPrRawReader {
  if (!prRawReader) {
    throw new Error(
      'Dispatch PR raw reader is not registered; ensure gateway domain ports are wired',
    );
  }
  return prRawReader;
}
