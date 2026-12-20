import { useLocalSearchParams } from 'expo-router';
import { useEffect, useRef } from 'react';

import {
  type ArtifactManifestEntry,
  DECISION_EVIDENCE_RECIPE_RUN_PARAM,
} from '../../lib/artifact-url';
import { routeParamString } from '../workspace-shared/route-params';

/**
 * Opens the file a link names in `evidence`, once the files of the recipe run it names are on
 * screen: another attempt can hold a file of the same name. With an acceptance criterion (`ac`)
 * the link opens that criterion's own viewer instead.
 */
export function useLinkedEvidenceFile(
  manifest: readonly ArtifactManifestEntry[],
  selectedRecipeRunId: string | null,
  openEntry: (entry: ArtifactManifestEntry) => void,
): void {
  const { runId, ac, evidence, recipeRun, evidenceDecision, bundleDigest } = useLocalSearchParams();
  const path = routeParamString(ac) ? '' : routeParamString(evidence);
  const recipeRunId = routeParamString(recipeRun).trim();
  const pins = [routeParamString(evidenceDecision), routeParamString(bundleDigest)];
  const link = path ? JSON.stringify([routeParamString(runId), path, recipeRunId, ...pins]) : '';
  // A pinned snapshot has one set of files, whichever recipe run is selected.
  const listed =
    !recipeRunId ||
    pins.some(Boolean) ||
    (selectedRecipeRunId ?? DECISION_EVIDENCE_RECIPE_RUN_PARAM) === recipeRunId;
  const opened = useRef('');

  useEffect(() => {
    // Once per link: a later read of the files must not reopen what the reader closed.
    if (opened.current === link || !listed) return;
    const entry = manifest.find((file) => file.path === path);
    if (link && !entry) return;
    opened.current = link;
    if (entry) openEntry(entry);
  }, [link, listed, manifest, openEntry, path]);
}
