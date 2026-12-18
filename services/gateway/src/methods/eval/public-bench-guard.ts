import type { Run } from '@farmslot/protocol';

export const SOURCE_LOCAL_PATCH_UNPUBLISHABLE = 'SOURCE_LOCAL_PATCH_UNPUBLISHABLE';

export class PublicBenchSourceError extends Error {
  readonly code = SOURCE_LOCAL_PATCH_UNPUBLISHABLE;
}

/** Unpublished local patch inputs never leave the farm through a public bench export. */
export function assertPublicBenchSourcesPublishable(
  run: Pick<Run, 'id' | 'sourceProvenance' | 'sourcePlan'>,
): void {
  if (
    run.sourceProvenance?.containsLocalPatch === true ||
    run.sourceProvenance?.lock.containsLocalPatch === true ||
    run.sourcePlan?.lock.containsLocalPatch === true
  )
    throw new PublicBenchSourceError(
      `Run ${run.id} executed with a local source patch; its results cannot be published to a public bench`,
    );
}
