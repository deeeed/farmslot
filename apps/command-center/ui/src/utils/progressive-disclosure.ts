import type { NativeSessionCatalogResult } from '@farmslot/protocol';

export interface WorkerNodePickerVisibilityInput {
  eligibleNodes: readonly string[];
  slotId?: string;
  chosenNode?: string;
  hasProfileError?: boolean;
}

export interface AccountProfilePickerVisibilityInput {
  profilesCount: number;
  selectedProfileId?: string;
  showAccountProfilesPref?: boolean;
  hasActiveProfileError?: boolean;
}

/**
 * Deduplicated, deterministically sorted execution nodes from the native catalog
 * that support account profiles, optionally scoped to contexts matching `project`.
 */
export function eligibleDispatchProfileNodes(
  catalog: Pick<NativeSessionCatalogResult, 'contexts'> | undefined,
  project?: string,
): string[] {
  const normalizedProject = project?.trim();
  const nodes = new Set<string>();
  for (const context of catalog?.contexts ?? []) {
    if (!context.supportsProfiles) continue;
    if (normalizedProject && context.project !== normalizedProject) continue;
    nodes.add(context.executionNodeId ?? 'local');
  }
  return [...nodes].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/**
 * Show the worker node picker in Dispatch only when there is an actual multi-node
 * choice under automatic slot selection, an invalid/stale node selection, or an active
 * profile error requiring recovery.
 */
export function shouldShowWorkerNodePicker(input: WorkerNodePickerVisibilityInput): boolean {
  const { eligibleNodes, slotId, chosenNode, hasProfileError } = input;
  return (
    (!slotId && eligibleNodes.length > 1) ||
    Boolean(chosenNode && !eligibleNodes.includes(chosenNode)) ||
    Boolean(hasProfileError)
  );
}

/**
 * Show the account profile selector in launch/dispatch surfaces when named profiles exist,
 * a profile is already selected, the user explicitly opted in via Settings, or an active
 * profile selection has an error.
 */
export function shouldShowAccountProfilePicker(
  input: AccountProfilePickerVisibilityInput,
): boolean {
  const { profilesCount, selectedProfileId, showAccountProfilesPref, hasActiveProfileError } =
    input;
  return (
    profilesCount > 0 ||
    Boolean(selectedProfileId) ||
    Boolean(showAccountProfilesPref) ||
    (Boolean(selectedProfileId) && Boolean(hasActiveProfileError))
  );
}
