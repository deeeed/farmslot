import React from 'react';
import { ActivityIndicator, Pressable, ScrollView, Text, View } from 'react-native';

import type { RunFamilyGroup } from '@farmslot/protocol';

import { FilterEmptyState } from '../../../components/FilterEmptyState';
import type { ArtifactHttpHeaders } from '../../../lib/artifact-url';
import { baseStyles, colors } from '../../../lib/theme';
import type { RunsEmptyStateKind } from '../runs-list-model';
import { runsFamilyStyles } from '../styles/runs-family.styles';
import { runsScreenStyles as styles } from '../styles/runs-screen.styles';

import { RecentFamilyShortcut } from './RecentFamilyShortcut';

function NoActiveRunsWorkspace({
  recentFamilies,
  onShowCompleted,
  bottomInset,
  gatewayUrl,
  artifactAuthHeaders,
}: {
  recentFamilies: RunFamilyGroup[];
  onShowCompleted: () => void;
  bottomInset: number;
  gatewayUrl: string;
  artifactAuthHeaders: ArtifactHttpHeaders;
}) {
  return (
    <ScrollView
      style={styles.emptyWorkspaceScroll}
      contentContainerStyle={[
        styles.emptyWorkspaceContent,
        { paddingBottom: styles.emptyWorkspaceContent.paddingBottom + bottomInset },
      ]}
    >
      <View style={styles.emptyWorkspaceHero}>
        <Text style={styles.emptyWorkspaceTitle}>No active runs</Text>
        <Text style={styles.emptyWorkspaceCopy}>
          Recent family workspaces are still available for review, artifacts, recipe evidence, and
          diffs.
        </Text>
        <Pressable style={styles.emptyActionButton} onPress={onShowCompleted}>
          <Text style={styles.emptyActionText}>Show completed runs</Text>
        </Pressable>
      </View>
      {recentFamilies.length > 0 ? (
        <View style={runsFamilyStyles.recentFamiliesBlock}>
          <Text style={runsFamilyStyles.recentFamiliesTitle}>Recent workspaces</Text>
          {recentFamilies.map((group) => (
            <RecentFamilyShortcut
              key={group.familyId}
              group={group}
              gatewayUrl={gatewayUrl}
              artifactAuthHeaders={artifactAuthHeaders}
            />
          ))}
        </View>
      ) : null}
    </ScrollView>
  );
}

export interface RunsEmptyStateProps {
  emptyState: RunsEmptyStateKind;
  recentFamilies: RunFamilyGroup[];
  bottomInset: number;
  gatewayUrl: string;
  artifactAuthHeaders: ArtifactHttpHeaders;
  onClearSearch: () => void;
  onClearFilters: () => void;
  onShowCompleted: () => void;
}

export const RunsEmptyState = React.memo(function RunsEmptyState({
  emptyState,
  recentFamilies,
  bottomInset,
  gatewayUrl,
  artifactAuthHeaders,
  onClearSearch,
  onClearFilters,
  onShowCompleted,
}: RunsEmptyStateProps) {
  switch (emptyState.kind) {
    case 'syncing':
      return (
        <View style={[styles.emptyContainer, { paddingBottom: bottomInset }]}>
          <ActivityIndicator size="large" color={colors.accent} />
          <Text style={[baseStyles.textSecondary, styles.syncEmptyText]}>{emptyState.message}</Text>
        </View>
      );
    case 'search-empty':
      return (
        <FilterEmptyState
          message="No runs match the current search."
          onClear={onClearSearch}
          style={{ flex: 1, paddingBottom: bottomInset }}
        />
      );
    case 'filter-empty':
      return (
        <FilterEmptyState
          message={emptyState.message}
          onClear={onClearFilters}
          style={{ flex: 1, paddingBottom: bottomInset }}
        />
      );
    case 'no-active-with-recent':
      return (
        <NoActiveRunsWorkspace
          recentFamilies={recentFamilies}
          onShowCompleted={onShowCompleted}
          bottomInset={bottomInset}
          gatewayUrl={gatewayUrl}
          artifactAuthHeaders={artifactAuthHeaders}
        />
      );
    case 'sync-error':
    case 'default-empty':
      return (
        <View style={[styles.emptyContainer, { paddingBottom: bottomInset }]}>
          <Text style={baseStyles.textSecondary}>{emptyState.message}</Text>
        </View>
      );
  }
});
