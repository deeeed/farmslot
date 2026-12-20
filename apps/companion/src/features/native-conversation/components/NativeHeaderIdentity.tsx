import { Ionicons } from '@expo/vector-icons';
import { memo, useCallback, useMemo, useState } from 'react';
import { Image, Pressable, Text, View } from 'react-native';

import {
  type NativeOriginalPrompt,
  nativeOriginalPrompt,
  type NativeSessionInfo,
  type NativeSessionOpeningPrompt,
} from '@farmslot/protocol';

import { BottomSheet, BottomSheetHeader } from '../../../components/BottomSheet';
import { triggerSelectionHaptic } from '../../../lib/haptics';
import { compactModelName, nativeProviderIcon } from '../../../lib/native-provider-icon';
import { colors } from '../../../lib/theme';
import { useCopyText } from '../use-copy-text';

import { PROVIDER_ICON_SOURCES } from './native-provider-icon-sources';
import { headerIdentityStyles as styles } from './NativeHeaderIdentity.styles';
import { NativeOriginalPromptCard } from './NativeOriginalPromptCard';

/** The session fields the nav bar shows, kept stable so the header re-renders only when they change. */
export interface NativeHeaderIdentityInfo {
  id: string;
  name?: string;
  workerLabel?: string;
  runner: string;
  model?: string;
  executionNodeId: string;
  cwd?: string;
  prompt?: NativeOriginalPrompt;
}

/** Identity fields of the open session, stable while only its live state changes. */
export function useNativeHeaderIdentityInfo(
  session: NativeSessionInfo | undefined,
  workerLabel: string | undefined,
  openingPrompt: NativeSessionOpeningPrompt | undefined,
): NativeHeaderIdentityInfo | undefined {
  const id = session?.id;
  const name = session?.name;
  const runner = session?.runner;
  const model = session?.observedModel ?? session?.model;
  const executionNodeId = session?.executionNodeId;
  const cwd = session?.cwd;
  // A streamed event can bring an equal copy of the prompt, which is no change to the header.
  const { text, at, truncated } = openingPrompt ?? {};
  const snippet = session?.openingPromptSnippet;
  const prompt = useMemo(
    () => nativeOriginalPrompt(text === undefined ? undefined : { text, at, truncated }, snippet),
    [text, at, truncated, snippet],
  );
  return useMemo(
    () =>
      id && runner && executionNodeId
        ? { id, name, workerLabel, runner, model, executionNodeId, cwd, prompt }
        : undefined,
    [id, name, workerLabel, runner, model, executionNodeId, cwd, prompt],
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
      header={
        <BottomSheetHeader
          title={headerTitle(info)}
          closeLabel="Close"
          closeTestID="companion-native-info-close"
          onClose={onClose}
        />
      }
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
        {info.prompt ? (
          <NativeOriginalPromptCard key={info.id} id={info.id} prompt={info.prompt} />
        ) : null}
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
  /** Bookmarks, words and chapters of the open session. */
  onOpenOutline: () => void;
  /** Absent in embedded hosts, which own their own navigation. */
  onOpenConnection?: () => void;
}

/** Row 1 trailing icons: watchlist star, session outline, and session details. */
export const NativeHeaderActions = memo(function NativeHeaderActions({
  info,
  watched,
  onToggleWatch,
  onOpenOutline,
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
        testID="companion-native-outline-open"
        accessibilityRole="button"
        accessibilityLabel="Session outline"
        hitSlop={6}
        style={styles.iconButton}
        onPress={onOpenOutline}
      >
        <Ionicons name="list-outline" size={20} color={colors.textPrimary} />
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
