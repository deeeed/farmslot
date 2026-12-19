import { useMemo, useState, useSyncExternalStore } from 'react';
import { type GestureResponderEvent, Text, View } from 'react-native';

import {
  isNativeHistoryUnloaded,
  type NativeHistoryWindowSummary,
  nativeRailMarks,
  nativeRailOffset,
  nativeRailTarget,
} from '@farmslot/protocol/client-cache';

import { BOOKMARK_COLORS, outlineStyles as styles } from '../styles/native-outline.styles';
import type { NativeSessionOutline } from '../use-native-session-outline';
import type { TranscriptPosition } from '../use-transcript-position';

export interface NativeOutlineRailProps {
  outline: NativeSessionOutline;
  window: NativeHistoryWindowSummary;
  position: TranscriptPosition;
  onJump: (sequence: number) => void;
}

/** The whole session as a strip beside the conversation: drag to find a place, let go to jump. */
export function NativeOutlineRail({ outline, window, position, onJump }: NativeOutlineRailProps) {
  const { model, hiddenKinds, termKey } = outline;
  const [height, setHeight] = useState(0);
  const [scrub, setScrub] = useState<{ top: number; label: string }>();
  const current = useSyncExternalStore(position.subscribe, position.read, position.read);
  const { scopeStart, totalEvents, earliestLoadedSequence, gap, windowed } = window;
  const rail = useMemo(
    () => ({ scopeStart, totalEvents, height }),
    [scopeStart, totalEvents, height],
  );
  const { bookmarks: all } = model;
  const bookmarks = useMemo(
    () => model.visibleBookmarks(hiddenKinds),
    // `all` is what the model derives the visible ones from.
    [model, all, hiddenKinds],
  );
  const marks = useMemo(() => nativeRailMarks(bookmarks, rail), [bookmarks, rail]);
  const at = (sequence: number) => nativeRailOffset(sequence, rail);

  const targetOf = (event: GestureResponderEvent) => {
    const top = Math.min(height, Math.max(0, event.nativeEvent.locationY));
    const target = nativeRailTarget(top, rail, bookmarks, (sequence) =>
      isNativeHistoryUnloaded(window, sequence),
    );
    const label = target.unloaded
      ? 'Not loaded yet. Let go to load'
      : (target.label ?? `Event ${target.sequence}`);
    return { top, label, sequence: target.sequence };
  };
  const step = (by: 1 | -1) => {
    const here = current ?? totalEvents;
    const next =
      by > 0
        ? bookmarks.find(({ sequence }) => sequence > here)
        : bookmarks.filter(({ sequence }) => sequence < here).at(-1);
    if (next) onJump(next.sequence);
  };
  const band = (key: string, from: number, through: number) => (
    <View
      key={key}
      pointerEvents="none"
      style={[styles.unloaded, { top: at(from), height: Math.max(0, at(through) - at(from)) }]}
    />
  );

  return (
    <View
      testID="companion-native-outline-rail"
      accessible
      accessibilityRole="adjustable"
      accessibilityLabel="Position in the session"
      accessibilityHint="Swipe up or down for the next or previous bookmark"
      accessibilityValue={{ min: scopeStart, max: totalEvents, now: current ?? totalEvents }}
      accessibilityActions={[{ name: 'increment' }, { name: 'decrement' }]}
      onAccessibilityAction={({ nativeEvent }) =>
        step(nativeEvent.actionName === 'increment' ? 1 : -1)
      }
      style={styles.rail}
      onLayout={(event) => setHeight(event.nativeEvent.layout.height)}
      onStartShouldSetResponder={() => true}
      onMoveShouldSetResponder={() => true}
      onResponderTerminationRequest={() => false}
      onResponderGrant={(event) => setScrub(targetOf(event))}
      onResponderMove={(event) => setScrub(targetOf(event))}
      onResponderRelease={(event) => {
        setScrub(undefined);
        onJump(targetOf(event).sequence);
      }}
      onResponderTerminate={() => setScrub(undefined)}
    >
      {windowed && earliestLoadedSequence !== undefined
        ? band('older', scopeStart, earliestLoadedSequence)
        : null}
      {gap ? band('gap', gap.after, gap.through) : null}
      {marks.map((mark) => {
        const error = mark.bookmarks.some(({ kind }) => kind === 'error');
        const kind = error ? 'error' : mark.bookmarks[0]!.kind;
        return (
          <View
            key={mark.bookmarks[0]!.sequence}
            pointerEvents="none"
            style={[styles.mark, { top: mark.top, backgroundColor: BOOKMARK_COLORS[kind] }]}
          />
        );
      })}
      {model.selectedTerm(termKey)?.matches.map((sequence) => (
        <View
          key={`match:${sequence}`}
          pointerEvents="none"
          style={[styles.match, { top: at(sequence) }]}
        />
      ))}
      {current !== undefined ? (
        <View pointerEvents="none" style={[styles.current, { top: at(current) }]} />
      ) : null}
      {scrub ? (
        <View pointerEvents="none" style={[styles.scrub, { top: Math.max(0, scrub.top - 16) }]}>
          <Text numberOfLines={2} style={styles.scrubText}>
            {scrub.label}
          </Text>
        </View>
      ) : null}
    </View>
  );
}
