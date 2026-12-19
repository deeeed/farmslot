import { Ionicons } from '@expo/vector-icons';
import { Pressable, ScrollView, Text, View } from 'react-native';

import type {
  CompanionCopilotOpsDockState,
  CompanionOpsDockDecisionItem,
  CompanionOpsDockRunItem,
} from '../../../lib/copilot-ops-dock';
import { colors } from '../../../lib/theme';
import { copilotOpsDockStyles as styles } from '../styles/copilot-ops-dock.styles';

export function CopilotOpsDock({
  dock,
  expanded,
  embedded = true,
  onToggle,
  onOpenDecision,
  onAskDecision,
  onOpenRun,
  onAskRun,
}: {
  dock: CompanionCopilotOpsDockState;
  expanded: boolean;
  embedded?: boolean;
  onToggle: () => void;
  onOpenDecision: (decision: CompanionOpsDockDecisionItem) => void;
  onAskDecision: (decision: CompanionOpsDockDecisionItem) => void;
  onOpenRun: (run: CompanionOpsDockRunItem) => void;
  onAskRun: (run: CompanionOpsDockRunItem) => void;
}) {
  if (dock.isEmpty) return null;

  return (
    <View
      testID="companion-copilot-ops-dock"
      style={embedded ? styles.container : styles.containerCard}
    >
      <Pressable
        testID="companion-copilot-ops-toggle"
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        style={styles.pillBar}
        onPress={onToggle}
      >
        <View style={styles.pillLeft}>
          {dock.pendingDecisions.length > 0 ? <View style={styles.attentionDot} /> : null}
          <Text
            numberOfLines={1}
            style={[styles.pillText, dock.hasAttention && styles.pillTextAttention]}
          >
            {dock.summaryLabel}
          </Text>
        </View>
        <Ionicons
          name={expanded ? 'chevron-up' : 'chevron-down'}
          size={15}
          color={colors.textSecondary}
        />
      </Pressable>

      {expanded ? (
        <ScrollView
          nestedScrollEnabled
          style={styles.drawer}
          contentContainerStyle={styles.drawerContent}
        >
          {dock.pendingDecisions.length > 0 ? (
            <View style={styles.section}>
              <Text style={styles.sectionTitle}>
                Pending decisions ({dock.pendingDecisions.length})
              </Text>
              {dock.pendingDecisions.map((decision) => (
                <View
                  key={decision.id}
                  testID={`companion-copilot-ops-decision-${decision.id}`}
                  style={styles.row}
                >
                  <Pressable
                    accessibilityRole="button"
                    style={styles.rowMain}
                    onPress={() => onOpenDecision(decision)}
                  >
                    <View style={styles.rowTop}>
                      <View style={[styles.badge, styles.badgeWarn]}>
                        <Text style={[styles.badgeText, styles.badgeTextWarn]}>
                          {decision.typeLabel}
                        </Text>
                      </View>
                      {decision.ticketOrPr ? (
                        <Text numberOfLines={1} style={styles.rowMeta}>
                          {decision.ticketOrPr}
                        </Text>
                      ) : null}
                    </View>
                    <Text numberOfLines={1} style={styles.rowTitle}>
                      {decision.title}
                    </Text>
                  </Pressable>
                  <Pressable
                    testID={`companion-copilot-ops-ask-decision-${decision.id}`}
                    accessibilityRole="button"
                    style={styles.askBtn}
                    onPress={() => onAskDecision(decision)}
                  >
                    <Text style={styles.askBtnText}>Ask</Text>
                  </Pressable>
                </View>
              ))}
            </View>
          ) : null}

          {dock.activeRuns.length > 0 ? (
            <View style={styles.section}>
              <Text style={styles.sectionTitle}>Active runs ({dock.totalActiveRuns})</Text>
              {dock.activeRuns.map((run) => (
                <View
                  key={run.id}
                  testID={`companion-copilot-ops-run-${run.id}`}
                  style={styles.row}
                >
                  <Pressable
                    accessibilityRole="button"
                    style={styles.rowMain}
                    onPress={() => onOpenRun(run)}
                  >
                    <View style={styles.rowTop}>
                      <View
                        style={[
                          styles.badge,
                          run.needsAttention ? styles.badgeWarn : styles.badgeOk,
                        ]}
                      >
                        <Text
                          style={[
                            styles.badgeText,
                            run.needsAttention ? styles.badgeTextWarn : styles.badgeTextOk,
                          ]}
                        >
                          {run.statusLabel}
                        </Text>
                      </View>
                      <Text numberOfLines={1} style={styles.rowMeta}>
                        {run.project}
                        {run.slotId ? ` · ${run.slotId}` : ''}
                      </Text>
                    </View>
                    <Text numberOfLines={1} style={styles.rowTitle}>
                      {run.ticketOrPr || run.shortId}
                      {run.activeStep ? ` · ${run.activeStep}` : ''}
                    </Text>
                  </Pressable>
                  <Pressable
                    testID={`companion-copilot-ops-ask-run-${run.id}`}
                    accessibilityRole="button"
                    style={styles.askBtn}
                    onPress={() => onAskRun(run)}
                  >
                    <Text style={styles.askBtnText}>Ask</Text>
                  </Pressable>
                </View>
              ))}
              {dock.overflowRunCount > 0 ? (
                <Text style={styles.overflowText}>
                  +{dock.overflowRunCount} more active{' '}
                  {dock.overflowRunCount === 1 ? 'run' : 'runs'} in Runs
                </Text>
              ) : null}
            </View>
          ) : null}
        </ScrollView>
      ) : null}
    </View>
  );
}
