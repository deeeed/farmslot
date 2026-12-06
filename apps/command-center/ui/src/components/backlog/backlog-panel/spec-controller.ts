import type { BacklogItem, BacklogSpecGetResult } from '@farmslot/protocol';
import { Methods } from '@farmslot/protocol';
import { resourceQuery } from '@farmslot/protocol/client-cache';

import { readStored } from '../../shared/read-current.js';
import { shouldForceReloadBacklogSpecAfterRefine } from '../backlog-panel-model.js';

import { getSelectedItem } from './query-selectors.js';
import type { BacklogPanelHost } from './types.js';
import { writeUrlState } from './url-state.js';

export function setSpecViewerOpen(host: BacklogPanelHost, open: boolean): void {
  host._specViewerOpen = open;
  writeUrlState(host);
  const item = getSelectedItem(host);
  if (open && item) void loadSpec(host, item);
}

export async function loadSpec(
  host: BacklogPanelHost,
  item: BacklogItem,
  options?: { force?: boolean },
): Promise<void> {
  if (!item.specPath) return;
  if (host._specLoadingItemId === item.id) {
    // Do not drop a forced refresh that lands during an in-flight load.
    if (options?.force) host._specForceReloadPending.add(item.id);
    return;
  }
  if (!options?.force && host._specContents[item.id]) return;
  host._specLoadingItemId = item.id;
  host._specErrors = { ...host._specErrors, [item.id]: '' };
  try {
    const applyStored = (result: BacklogSpecGetResult) => {
      host._specContents = { ...host._specContents, [item.id]: result };
    };
    applyStored(
      await readStored<BacklogSpecGetResult>(
        resourceQuery<BacklogSpecGetResult>(Methods.BACKLOG_SPEC_GET, {
          itemId: item.id,
        }),
        applyStored,
      ),
    );
  } catch (error) {
    const nextContents = { ...host._specContents };
    delete nextContents[item.id];
    host._specContents = nextContents;
    host._specErrors = {
      ...host._specErrors,
      [item.id]: error instanceof Error ? error.message : String(error),
    };
  } finally {
    host._specLoadingItemId = '';
    if (host._specForceReloadPending.has(item.id)) {
      host._specForceReloadPending.delete(item.id);
      void loadSpec(host, item, { force: true });
    }
  }
}

/** Spec reads remain imperative; the owning writer refreshes the shared backlog observation. */
export async function refreshItemAfterRefinement(
  host: BacklogPanelHost,
  item: BacklogItem,
): Promise<void> {
  if (shouldForceReloadBacklogSpecAfterRefine(item)) {
    await loadSpec(host, item, { force: true });
  }
}
