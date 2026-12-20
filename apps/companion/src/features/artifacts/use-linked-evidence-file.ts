import { useLocalSearchParams } from 'expo-router';
import { useEffect, useRef } from 'react';

import type { ArtifactManifestEntry } from '../../lib/artifact-url';
import { routeParamString } from '../workspace-shared/route-params';

/**
 * Opens the file a link names in `evidence`, once the run's files are read. With an acceptance
 * criterion (`ac`) the link opens that criterion's own viewer instead.
 */
export function useLinkedEvidenceFile(
  manifest: readonly ArtifactManifestEntry[],
  openEntry: (entry: ArtifactManifestEntry) => void,
): void {
  const { runId, ac, evidence } = useLocalSearchParams();
  const path = routeParamString(ac) ? '' : routeParamString(evidence);
  const link = path ? `${routeParamString(runId)} ${path}` : '';
  const opened = useRef('');

  useEffect(() => {
    // Once per link: a later read of the files must not reopen what the reader closed.
    if (opened.current === link) return;
    const entry = manifest.find((file) => file.path === path);
    if (link && !entry) return;
    opened.current = link;
    if (entry) openEntry(entry);
  }, [link, manifest, openEntry, path]);
}
