import React from 'react';
import { Text, View } from 'react-native';

import { type CIDecisionCheckView } from '@farmslot/protocol';

import { decisionWorkspaceStyles as styles } from '../styles/decision-workspace.styles';

import { DecisionCockpitAction } from './DecisionCockpitPrimitives';

export const DecisionCIContextCard = React.memo(function DecisionCIContextCard({
  ci,
  ciBusy,
  ciError,
  onRefreshCI,
  onOpenCILink,
}: {
  ci: CIDecisionCheckView;
  ciBusy?: boolean;
  ciError?: string | null;
  onRefreshCI?: () => void;
  onOpenCILink?: (url: string) => void;
}) {
  return (
    <View testID="decision-ci-context" style={styles.ciContext}>
      <View style={styles.workspaceCockpitHeader}>
        <Text style={styles.workspaceCockpitTitle}>CI check context</Text>
        <DecisionCockpitAction
          label={ciBusy ? 'Refreshing…' : 'Refresh checks'}
          testID="decision-ci-refresh"
          onPress={() => onRefreshCI?.()}
          disabled={ciBusy}
        />
      </View>
      <View style={styles.ciComparison}>
        {[ci.snapshot, ci.current].map((group, index) =>
          group ? (
            <View
              key={group.label}
              testID={index === 0 ? 'ci-snapshot' : 'ci-current'}
              style={styles.ciGroup}
            >
              <Text style={styles.metaValue}>{group.label}</Text>
              <Text style={styles.workspaceCockpitMeta}>Fetched: {group.age}</Text>
              {group.note ? <Text style={styles.workspaceCockpitMeta}>{group.note}</Text> : null}
              {group.state === 'available' && group.rows.length === 0 ? (
                <Text style={styles.workspaceCockpitMeta}>No checks reported.</Text>
              ) : null}
              {group.rows.map((check, row) => (
                <View key={`${check.name}:${row}`} style={styles.ciCheck}>
                  <Text style={styles.metaValue}>{check.name}</Text>
                  <Text style={styles.workspaceCockpitMeta}>
                    Status: {check.status} · Conclusion: {check.conclusion}
                  </Text>
                  <View style={styles.ciContext}>
                    <Text style={styles.workspaceCockpitMeta}>Check activity: {check.age}</Text>
                    {check.detailsUrl ? (
                      <DecisionCockpitAction
                        label="Open check"
                        onPress={() => onOpenCILink?.(check.detailsUrl!)}
                      />
                    ) : (
                      <Text style={styles.workspaceCockpitMeta}>Link: Not recorded</Text>
                    )}
                  </View>
                </View>
              ))}
            </View>
          ) : null,
        )}
      </View>
      {ciError ? <Text style={styles.errorText}>{ciError}</Text> : null}
    </View>
  );
});
