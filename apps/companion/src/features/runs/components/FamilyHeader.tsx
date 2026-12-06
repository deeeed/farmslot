import { useRouter } from 'expo-router';
import React, { useCallback } from 'react';
import { Pressable, Text, View } from 'react-native';

import type { RunFamilyGroup } from '@farmslot/protocol';

import { colors } from '../../../lib/theme';
import { familySectionRouteContextParams } from '../../../lib/workspace-navigation';
import { relativeTime } from '../../workspace-shared/format';
import { familyRetrospectiveLabel, formatFamilyMeta, shortFamilyId } from '../runs-list-model';
import { runsFamilyStyles as styles } from '../styles/runs-family.styles';

import { ProjectBadge } from './ProjectBadge';

export interface FamilyHeaderProps {
  group: RunFamilyGroup;
  familyIndex: number;
  familyCount: number;
}

export const FamilyHeader = React.memo(function FamilyHeader({
  group,
  familyIndex,
  familyCount,
}: FamilyHeaderProps) {
  const router = useRouter();
  const latestRunId = group.representativeRun.id;
  const retrospectiveTone = group.pendingRetrospectiveCount ? colors.statusWarn : colors.statusOk;
  const retrospectiveLabel = familyRetrospectiveLabel(group);
  const metaText = formatFamilyMeta(group, relativeTime(group.latestCreatedAt));

  const handleOpenFamily = useCallback(() => {
    router.push({
      pathname: '/family/[familyId]',
      params: {
        familyId: group.familyId,
        project: group.project,
        runId: latestRunId,
        ...familySectionRouteContextParams('focus'),
        section: 'focus',
      },
    });
  }, [group.familyId, group.project, latestRunId, router]);

  return (
    <View style={[styles.familySectionHeader, familyIndex > 0 && styles.familySectionHeaderGap]}>
      <View style={styles.familyAccentStrip} />
      <View style={styles.familyHeaderTop}>
        <View style={styles.familyTitleBlock}>
          <View style={styles.familyEyebrowRow}>
            <ProjectBadge project={group.project} />
            <Text style={styles.familyEyebrow}>
              Family {familyIndex + 1}/{familyCount}
            </Text>
            <Text style={styles.familyRunCountPill}>
              {group.runs.length} run{group.runs.length === 1 ? '' : 's'}
            </Text>
            {retrospectiveLabel ? (
              <Text
                style={[
                  styles.familyRetrospectivePill,
                  {
                    backgroundColor: retrospectiveTone + '22',
                    borderColor: retrospectiveTone + '66',
                    color: retrospectiveTone,
                  },
                ]}
              >
                {retrospectiveLabel}
              </Text>
            ) : null}
            <Text style={styles.familyIdPill}>family:{shortFamilyId(group.familyId)}</Text>
          </View>
          <Text style={styles.familyTitle}>{group.familyRootTicketOrPr}</Text>
          <Text style={styles.familyMeta} numberOfLines={1}>
            {metaText}
          </Text>
        </View>
        <View style={styles.familyHeaderActions}>
          <Pressable
            style={styles.familyOpenButton}
            accessibilityLabel={`Open family ${group.familyId}`}
            onPress={handleOpenFamily}
          >
            <Text style={styles.familyOpenText}>Open family</Text>
          </Pressable>
        </View>
      </View>
      {group.familySummary ? <Text style={styles.familySummary}>{group.familySummary}</Text> : null}
    </View>
  );
});
