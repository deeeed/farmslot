import { Ionicons } from '@expo/vector-icons';
import { memo, useCallback, useMemo, useState } from 'react';
import { Image, Pressable, Text, View } from 'react-native';

import type { NativeSessionInfo } from '@farmslot/protocol';

import { BottomSheet } from '../../../components/BottomSheet';
import { triggerSelectionHaptic } from '../../../lib/haptics';
import { compactModelName, nativeProviderIcon } from '../../../lib/native-provider-icon';
import { colors } from '../../../lib/theme';
import { useCopyText } from '../use-copy-text';

import { PROVIDER_ICON_SOURCES } from './native-provider-icon-sources';
import { headerIdentityStyles as styles } from './NativeHeaderIdentity.styles';

/** The session fields the nav bar shows; primitives so the header re-renders only when they change. */
export interface NativeHeaderIdentityInfo {
  id: string;
  name?: string;
  workerLabel?: string;
  runner: string;
  model?: string;
  executionNodeId: string;
  cwd?: string;
}

/** Identity fields of the open session, stable while only its live state changes. */
export function useNativeHeaderIdentityInfo(
  session: NativeSessionInfo | undefined,
  workerLabel: string | undefined,
): NativeHeaderIdentityInfo | undefined {
  const id = session?.id;
  const name = session?.name;
  const runner = session?.runner;
  const model = session?.observedModel ?? session?.model;
  const executionNodeId = session?.executionNodeId;
  const cwd = session?.cwd;
  return useMemo(
    () =>
      id && runner && executionNodeId
        ? { id, name, workerLabel, runner, model, executionNodeId, cwd }
        : undefined,
    [id, name, workerLabel, runner, model, executionNodeId, cwd],
  );
}

function headerTitle(info: NativeHeaderIdentityInfo): string {
  return info.name?.trim() || info.workerLabel || `Session ${info.id.slice(0, 8)}`;
}

/** Row 1 of the conversation header: title, then provider mark, model and execution node. */
export const NativeHeaderTitle = memo(function NativeHeaderTitle({
  info,
}: {
  info: NativeHeaderIdentityInfo;
}) {
  const icon = nativeProviderIcon(info.runner, info.model);
  const model = compactModelName(info.model) ?? 'Default model';
  return (
    <View style={styles.titleBlock}>
      <Text testID="companion-native-title" numberOfLines={1} style={styles.title}>
        {headerTitle(info)}
      </Text>
      <View
        testID="companion-native-identity"
        accessible
        accessibilityLabel={`${info.runner} · ${model} · ${info.executionNodeId} · ${info.id}`}
        style={styles.subtitleRow}
      >
        {icon ? (
          <Image
            testID={`companion-native-provider-${icon}`}
            source={PROVIDER_ICON_SOURCES[icon]}
            style={styles.providerIcon}
            resizeMode="contain"
          />
        ) : null}
        <Text numberOfLines={1} ellipsizeMode="middle" style={styles.subtitle}>
          {model} · {info.executionNodeId}
        </Text>
      </View>
    </View>
  );
});

function DetailRow({ label, value }: { label: string; value: string | undefined }) {
  if (!value) return null;
  return (
    <View style={styles.detailRow}>
      <Text style={styles.detailLabel}>{label}</Text>
      <Text selectable style={styles.detailValue}>
        {value}
      </Text>
    </View>
  );
}

function NativeSessionInfoSheet({
  info,
  onClose,
  onOpenConnection,
}: {
  info: NativeHeaderIdentityInfo;
  onClose: () => void;
  onOpenConnection?: () => void;
}) {
  const { copied, copy } = useCopyText(info.id, info.id);
  return (
    <BottomSheet
      presentation="modal"
      visible
      onClose={onClose}
      testID="companion-native-info-sheet"
      backdropTestID="companion-native-info-backdrop"
      backdropAccessibilityLabel="Close session details"
      header={<Text style={styles.sheetTitle}>{headerTitle(info)}</Text>}
    >
      <View style={styles.sheetBody}>
        <View style={styles.detailRow}>
          <Text style={styles.detailLabel}>Session</Text>
          <Text selectable testID="companion-native-info-session-id" style={styles.detailValue}>
            {info.id}
          </Text>
          <Pressable
            testID="companion-native-info-copy-id"
            accessibilityRole="button"
            style={styles.sheetButton}
            onPress={() => void copy()}
          >
            <Text style={styles.sheetButtonText}>
              {copied === undefined ? 'Copy ID' : copied ? 'Copied' : 'Copy failed'}
            </Text>
          </Pressable>
        </View>
        <DetailRow label="Runner" value={info.runner} />
        <DetailRow label="Model" value={info.model ?? 'Default model'} />
        <DetailRow label="Node" value={info.executionNodeId} />
        <DetailRow label="Worker" value={info.workerLabel} />
        <DetailRow label="Directory" value={info.cwd} />
        {onOpenConnection ? (
          <Pressable
            testID="companion-native-connection"
            accessibilityRole="button"
            style={styles.sheetButton}
            onPress={() => {
              onClose();
              onOpenConnection();
            }}
          >
            <Text style={styles.sheetButtonText}>Connection</Text>
          </Pressable>
        ) : null}
      </View>
    </BottomSheet>
  );
}

export interface NativeHeaderActionsProps {
  info: NativeHeaderIdentityInfo;
  watched: boolean;
  onToggleWatch?: () => void;
  /** Older output lives only on the host; the Saved output icon shows a dot. */
  hasSavedOutput: boolean;
  onReadSaved: () => void;
  /** Absent in embedded hosts, which own their own navigation. */
  onOpenConnection?: () => void;
}

/** Row 1 trailing icons: watchlist star, Saved output, and session details. */
export const NativeHeaderActions = memo(function NativeHeaderActions({
  info,
  watched,
  onToggleWatch,
  hasSavedOutput,
  onReadSaved,
  onOpenConnection,
}: NativeHeaderActionsProps) {
  const [infoOpen, setInfoOpen] = useState(false);
  const handleToggleWatch = useCallback(() => {
    triggerSelectionHaptic();
    onToggleWatch?.();
  }, [onToggleWatch]);
  return (
    <View style={styles.actions}>
      {onToggleWatch ? (
        <Pressable
          testID="companion-native-watch-toggle"
          accessibilityRole="button"
          accessibilityState={{ selected: watched }}
          accessibilityLabel={watched ? 'Unpin session from watchlist' : 'Pin session to watchlist'}
          hitSlop={6}
          style={styles.iconButton}
          onPress={handleToggleWatch}
        >
          <Ionicons
            name={watched ? 'star' : 'star-outline'}
            size={18}
            color={watched ? colors.statusWarn : colors.textPrimary}
          />
        </Pressable>
      ) : null}
      <Pressable
        testID="companion-native-history-open"
        accessibilityRole="button"
        accessibilityLabel={hasSavedOutput ? 'Saved output, older output on host' : 'Saved output'}
        hitSlop={6}
        style={styles.iconButton}
        onPress={onReadSaved}
      >
        <Ionicons name="time-outline" size={19} color={colors.textPrimary} />
        {hasSavedOutput ? (
          <View testID="companion-native-history-notice" style={styles.indicator} />
        ) : null}
      </Pressable>
      <Pressable
        testID="companion-native-info-open"
        accessibilityRole="button"
        accessibilityLabel="Session details"
        hitSlop={6}
        style={styles.iconButton}
        onPress={() => setInfoOpen(true)}
      >
        <Ionicons name="information-circle-outline" size={20} color={colors.textPrimary} />
      </Pressable>
      {infoOpen ? (
        <NativeSessionInfoSheet
          info={info}
          onClose={() => setInfoOpen(false)}
          onOpenConnection={onOpenConnection}
        />
      ) : null}
    </View>
  );
});
