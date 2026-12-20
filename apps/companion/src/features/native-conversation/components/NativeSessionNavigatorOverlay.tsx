// The chat navigator: the whole session on one opaque page, every part of it a way to jump.
import { Ionicons } from '@expo/vector-icons';
import { useCallback, useSyncExternalStore } from 'react';
import {
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  Text,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import type { NativeHistoryWindowSummary } from '@farmslot/protocol/client-cache';

import { useBottomSheetLifecycle } from '../../../components/use-bottom-sheet-lifecycle';
import { colors, spacing } from '../../../lib/theme';
import { eventPosition } from '../native-outline-scrubber';
import { outlineStyles as styles } from '../styles/native-outline.styles';
import type { NativeSessionOutline } from '../use-native-session-outline';
import type { TranscriptPosition } from '../use-transcript-position';

import { NativeOutlineScrubber } from './NativeOutlineScrubber';
import { NativeSessionOutlineTab, OutlineButton } from './NativeSessionOutlineTabs';

const TABS = [
  ['bookmarks', 'Bookmarks'],
  ['words', 'Words'],
  ['chapters', 'Chapters'],
] as const;

export interface NativeSessionNavigatorOverlayProps {
  outline: NativeSessionOutline;
  history?: NativeHistoryWindowSummary;
  position: TranscriptPosition;
  /** Closes the navigator and shows the event. */
  onJump: (sequence: number) => void;
  onLoadAll: () => void;
}

function NavigatorHeader({
  history,
  position,
  onClose,
}: Pick<NativeSessionNavigatorOverlayProps, 'history' | 'position'> & { onClose: () => void }) {
  const current = useSyncExternalStore(position.subscribe, position.read, position.read);
  return (
    <View style={styles.header}>
      <View style={styles.grow}>
        <Text accessibilityRole="header" style={styles.title}>
          Jump in chat
        </Text>
        {history?.totalEvents ? (
          <Text testID="companion-session-outline-position" style={styles.muted}>
            {eventPosition(current ?? history.totalEvents, history)}
          </Text>
        ) : null}
      </View>
      <Pressable
        testID="companion-session-outline-close"
        accessibilityRole="button"
        accessibilityLabel="Close"
        style={styles.close}
        onPress={onClose}
      >
        <Ionicons name="close" size={16} color={colors.textPrimary} />
        <Text style={styles.tabText}>Close</Text>
      </Pressable>
    </View>
  );
}

function NavigatorTabs({ outline }: { outline: NativeSessionOutline }) {
  const { tab, setTab, model, titlesAvailable } = outline;
  // The full list is a view of the bookmarks, not a tab of its own.
  const selected = tab === 'all' ? 'bookmarks' : tab;
  const hasChapters = titlesAvailable || model.chapters.length > 0 || tab === 'chapters';
  return (
    <View style={styles.tabs}>
      {TABS.filter(([id]) => id !== 'chapters' || hasChapters).map(([id, label]) => (
        <Pressable
          key={id}
          testID={`companion-outline-tab-${id}`}
          accessibilityRole="button"
          accessibilityState={{ selected: selected === id }}
          style={[styles.tab, selected === id && styles.tabOn]}
          onPress={() => setTab(id)}
        >
          <Text style={[styles.tabText, selected !== id && styles.tabTextOff]}>{label}</Text>
        </Pressable>
      ))}
    </View>
  );
}

export function NativeSessionNavigatorOverlay(props: NativeSessionNavigatorOverlayProps) {
  const { outline, history, position, onJump, onLoadAll } = props;
  const { tab, setTab } = outline;
  const insets = useSafeAreaInsets();
  const close = useCallback(() => setTab('closed'), [setTab]);
  // Counts as an open sheet, so the floating Co-Pilot button does not cover the track.
  const open = tab !== 'closed';
  useBottomSheetLifecycle(open, open, true, close);
  if (!open) return null;
  return (
    <Modal
      visible
      animationType="fade"
      presentationStyle="fullScreen"
      statusBarTranslucent
      navigationBarTranslucent
      supportedOrientations={['portrait', 'landscape']}
      onRequestClose={close}
    >
      {/* Sets its own bottom padding, so the safe area goes on the page inside it. */}
      <KeyboardAvoidingView
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}
        style={styles.page}
      >
        <View
          testID="companion-session-outline"
          style={[
            styles.grow,
            {
              paddingTop: insets.top + spacing.md,
              paddingBottom: insets.bottom + spacing.md,
              paddingLeft: insets.left,
              paddingRight: insets.right,
            },
          ]}
        >
          <NavigatorHeader history={history} position={position} onClose={close} />
          <NavigatorTabs outline={outline} />
          <View style={styles.body}>
            <ScrollView
              style={styles.grow}
              contentContainerStyle={styles.list}
              keyboardShouldPersistTaps="handled"
            >
              {history?.windowed ? (
                <View style={styles.row}>
                  <Text style={[styles.muted, styles.grow]}>Only loaded history is listed.</Text>
                  <OutlineButton
                    testID="companion-outline-load-all"
                    label={history.loadingEarlier ? 'Loading…' : 'Load from the start'}
                    disabled={history.loadingEarlier}
                    onPress={onLoadAll}
                  />
                </View>
              ) : null}
              <NativeSessionOutlineTab tab={tab} outline={outline} onJump={onJump} />
            </ScrollView>
            {history?.totalEvents ? (
              <NativeOutlineScrubber
                outline={outline}
                window={history}
                position={position}
                onJump={onJump}
              />
            ) : null}
          </View>
        </View>
      </KeyboardAvoidingView>
    </Modal>
  );
}
