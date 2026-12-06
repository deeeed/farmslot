import { Text, View } from 'react-native';

import type { SlotRunHistoryEntry } from '@farmslot/protocol';

import type { ArtifactHttpHeaders } from '../../../lib/artifact-url';
import type {
  HistoryRecipeEvidenceSummary,
  HistoryRunVisualEvidenceSummary,
} from '../slot-workspace-model';
import { slotWorkspaceStyles as styles } from '../styles/slot-workspace.styles';

import { HistoryRunCard } from './HistoryRunCard';
import { createHistoryRunNavHandlers } from './slot-history-navigation';
import type { SlotNavHelpers, SlotRouter } from './slot-workspace-navigation';

function SlotHistoryRunRow({
  entry,
  slotId,
  router,
  nav,
  decisionKind,
  recipeEvidence,
  runVisualEvidence,
  artifactAuthHeaders,
}: {
  entry: SlotRunHistoryEntry;
  slotId: string;
  router: SlotRouter;
  nav: SlotNavHelpers;
  decisionKind?: string;
  recipeEvidence?: HistoryRecipeEvidenceSummary;
  runVisualEvidence?: HistoryRunVisualEvidenceSummary;
  artifactAuthHeaders: ArtifactHttpHeaders;
}) {
  const handlers = createHistoryRunNavHandlers({
    router,
    slotId,
    entry,
    recipeEvidence,
    runVisualEvidence,
    decisionKind,
    nav,
  });
  return (
    <HistoryRunCard
      entry={entry}
      slotId={slotId}
      recipeEvidence={recipeEvidence}
      runVisualEvidence={runVisualEvidence}
      artifactAuthHeaders={artifactAuthHeaders}
      {...handlers}
    />
  );
}

export function SlotRecentRunsSection({
  visibleHistory,
  slotId,
  router,
  nav,
  decisionKind,
  historyRecipeEvidence,
  historyRunVisualEvidence,
  artifactAuthHeaders,
}: {
  visibleHistory: SlotRunHistoryEntry[];
  slotId: string;
  router: SlotRouter;
  nav: SlotNavHelpers;
  decisionKind?: string;
  historyRecipeEvidence: Record<string, HistoryRecipeEvidenceSummary>;
  historyRunVisualEvidence: Record<string, HistoryRunVisualEvidenceSummary>;
  artifactAuthHeaders: ArtifactHttpHeaders;
}) {
  if (visibleHistory.length === 0) return null;
  return (
    <View style={styles.recentRunsBlock}>
      <Text style={styles.recentRunsTitle}>Recent on this slot</Text>
      {visibleHistory.map((entry) => (
        <SlotHistoryRunRow
          key={entry.runId}
          entry={entry}
          slotId={slotId}
          router={router}
          nav={nav}
          decisionKind={decisionKind}
          recipeEvidence={historyRecipeEvidence[entry.runId]}
          runVisualEvidence={historyRunVisualEvidence[entry.runId]}
          artifactAuthHeaders={artifactAuthHeaders}
        />
      ))}
    </View>
  );
}
