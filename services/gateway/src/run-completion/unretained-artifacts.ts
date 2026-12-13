import { OPTIONAL_RECEIPT_UNAVAILABLE, parseRunBundleMissingData } from '@farmslot/run-bundle';

/**
 * The captured entries whose bytes the retained bundle does not hold, such as media the spool
 * had no room for: the slot may still have the only copy. Files the bundle never keeps and
 * optional receipts are not losses.
 */
export function unretainedArtifacts(missingData: readonly string[]): string[] {
  return missingData.filter((entry) => {
    const { reason } = parseRunBundleMissingData(entry);
    return reason !== 'excluded' && reason !== OPTIONAL_RECEIPT_UNAVAILABLE;
  });
}
