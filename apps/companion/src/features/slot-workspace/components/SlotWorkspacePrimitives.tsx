import { Image, Pressable, Text, View } from 'react-native';

import type { RecipeRunArtifactGroup } from '@farmslot/protocol';

import {
  type ArtifactHttpHeaders,
  type ArtifactManifestEntry,
  artifactSource,
  artifactUrlForEntry,
  classifyArtifact,
} from '../../../lib/artifact-url';
import { colors } from '../../../lib/theme';
import { slotWorkspaceStyles as styles } from '../styles/slot-workspace.styles';

export function ArtifactPreviewTile({
  artifact,
  runId,
  gatewayUrl,
  artifactAuthHeaders,
  onPress,
}: {
  artifact: ArtifactManifestEntry;
  runId: string;
  gatewayUrl: string;
  artifactAuthHeaders: ArtifactHttpHeaders;
  onPress: () => void;
}) {
  const mediaType = classifyArtifact(artifact);
  return (
    <Pressable style={styles.recipePreviewButton} onPress={onPress}>
      {mediaType === 'image' ? (
        <Image
          source={artifactSource(
            artifactUrlForEntry(gatewayUrl, runId, artifact),
            artifactAuthHeaders,
          )}
          style={styles.recipePreviewImage}
          resizeMode="cover"
        />
      ) : (
        <View style={styles.runEvidenceDocumentTile}>
          <Text style={styles.runEvidenceDocumentKind}>{mediaType.toUpperCase()}</Text>
          <Text style={styles.runEvidenceDocumentPath} numberOfLines={2}>
            {artifact.path.split('/').pop() ?? artifact.path}
          </Text>
        </View>
      )}
    </Pressable>
  );
}

export function WorkspaceMetric({
  label,
  value,
  compact,
  onPress,
  disabled,
}: {
  label: string;
  value: string;
  compact?: boolean;
  onPress?: () => void;
  disabled?: boolean;
}) {
  const content = (
    <>
      <Text style={styles.workspaceMetricLabel}>{label}</Text>
      <Text style={styles.workspaceMetricValue} numberOfLines={1}>
        {value}
        {onPress && !disabled ? ' ›' : ''}
      </Text>
    </>
  );
  if (onPress) {
    return (
      <Pressable
        style={[
          styles.workspaceMetric,
          compact && styles.workspaceMetricCompact,
          disabled && styles.workspaceActionButtonDisabled,
        ]}
        onPress={onPress}
        disabled={disabled}
      >
        {content}
      </Pressable>
    );
  }
  return (
    <View style={[styles.workspaceMetric, compact && styles.workspaceMetricCompact]}>
      {content}
    </View>
  );
}

export function WorkspaceAction({
  label,
  value,
  primary,
  onPress,
  disabled,
}: {
  label: string;
  value?: string;
  primary?: boolean;
  onPress: () => void;
  disabled?: boolean;
}) {
  return (
    <Pressable
      style={[
        styles.workspaceActionButton,
        primary && styles.workspaceActionButtonPrimary,
        disabled && styles.workspaceActionButtonDisabled,
      ]}
      onPress={onPress}
      disabled={disabled}
    >
      <Text style={[styles.workspaceActionText, primary && styles.workspaceActionTextPrimary]}>
        {label}
      </Text>
      {value ? (
        <Text style={styles.workspaceActionValue} numberOfLines={1}>
          {value}
        </Text>
      ) : null}
    </Pressable>
  );
}

export function recipeStatusColor(status: RecipeRunArtifactGroup['status']): string {
  if (status === 'pass') return colors.statusOk;
  if (status === 'fail') return colors.statusFail;
  return colors.textMuted;
}

export function healthColor(val: string): string {
  if (val.includes('OK') || val === 'LOCAL' || val.includes('Wallet')) return colors.statusOk;
  if (val.includes('FAIL')) return colors.statusFail;
  // OFF is a cold device or dev server that prepare boots, not a failure.
  if (val === '-' || val.includes('OFF')) return colors.textMuted;
  return colors.statusWarn;
}
