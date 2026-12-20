import { memo, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import {
  type GestureResponderEvent,
  type NativeTouchEvent,
  Pressable,
  Text,
  View,
} from 'react-native';

import {
  type NativeBookmark,
  type NativeHistoryWindowSummary,
  type NativeRail,
  nativeRailMarks,
  nativeRailOffset,
} from '@farmslot/protocol/client-cache';

import { triggerSelectionHaptic } from '../../../lib/haptics';
import {
  createLanding,
  eventPosition,
  eventTime,
  type Landing,
  matchOffsets,
  neighbourBookmark,
  previewCardTop,
  type Scrub,
  SCRUB_INSET,
  scrubPreview,
  scrubReleased,
  scrubTo,
  scrubTouch,
  unloadedBands,
} from '../native-outline-scrubber';
import { outlineStyles as styles } from '../styles/native-outline.styles';
import type { NativeSessionOutline } from '../use-native-session-outline';
import type { TranscriptPosition } from '../use-transcript-position';

export interface NativeOutlineScrubberProps {
  outline: NativeSessionOutline;
  window: NativeHistoryWindowSummary;
  position: TranscriptPosition;
  onJump: (sequence: number) => void;
}

/** The track's still parts, so a drag redraws only the thumb and the card. */
const ScrubberMarks = memo(function ScrubberMarks({
  window,
  rail,
  bookmarks,
  matches,
}: {
  window: NativeHistoryWindowSummary;
  rail: NativeRail;
  bookmarks: readonly NativeBookmark[];
  matches?: readonly number[];
}) {
  return (
    <>
      <View style={styles.trackLine} />
      {unloadedBands(window, rail).map(({ key, top, height }) => (
        <View key={key} style={[styles.unloaded, { top, height }]} />
      ))}
      {nativeRailMarks(bookmarks, rail).map((mark) => (
        <View
          key={mark.bookmarks[0]!.sequence}
          style={[
            styles.mark,
            mark.bookmarks.some(({ kind }) => kind === 'prompt') && styles.markPrompt,
            { top: mark.top },
          ]}
        />
      ))}
      {matchOffsets(matches ?? [], rail).map((top) => (
        <View key={`match:${top}`} style={[styles.match, { top }]} />
      ))}
    </>
  );
});

function PreviewCard({
  sequence,
  pinned,
  trackHeight,
  markTop,
  props,
  bookmarks,
  landing,
  onDismiss,
}: {
  sequence: number;
  pinned: boolean;
  trackHeight: number;
  markTop: number;
  props: NativeOutlineScrubberProps;
  bookmarks: readonly NativeBookmark[];
  landing: Landing;
  onDismiss: () => void;
}) {
  const { window, onJump } = props;
  const [height, setHeight] = useState(0);
  const { position, kind, label, at } = scrubPreview(sequence, window, bookmarks, landing);
  const time = eventTime(at);
  return (
    <View
      testID="companion-native-scrub-preview"
      pointerEvents={pinned ? 'auto' : 'none'}
      accessibilityLiveRegion="polite"
      style={[styles.preview, { top: previewCardTop(markTop, height, trackHeight) }]}
      onLayout={(event) => setHeight(event.nativeEvent.layout.height)}
    >
      <Text style={styles.muted}>{[kind, time].filter(Boolean).join(' · ')}</Text>
      <Text numberOfLines={3} style={styles.previewText}>
        {label}
      </Text>
      <Text style={styles.muted}>{position}</Text>
      {pinned ? (
        <View style={styles.row}>
          <Pressable
            testID="companion-native-scrub-jump"
            accessibilityRole="button"
            accessibilityLabel={`Jump to ${position}`}
            style={[styles.primary, styles.grow]}
            onPress={() => onJump(sequence)}
          >
            <Text style={styles.primaryText}>Jump</Text>
          </Pressable>
          <Pressable
            testID="companion-native-scrub-cancel"
            accessibilityRole="button"
            style={styles.button}
            onPress={onDismiss}
          >
            <Text style={styles.text}>Cancel</Text>
          </Pressable>
        </View>
      ) : (
        <Text style={styles.muted}>Let go to jump</Text>
      )}
    </View>
  );
}

/**
 * Whether an event is about one finger, which is then the one on the track. iOS reports fingers that
 * land together in one event, and can list one that is beside the track first.
 */
const touchesAlone = ({ nativeEvent }: GestureResponderEvent) =>
  nativeEvent.changedTouches.length === 1;

/**
 * The whole session as a full-height track. Dragging previews the event under the finger and
 * letting go jumps there; a tap holds the preview until Jump is pressed.
 */
export function NativeOutlineScrubber(props: NativeOutlineScrubberProps) {
  const { outline, window, position, onJump } = props;
  const { model, hiddenKinds, termKey, entries } = outline;
  const landing = useMemo(() => createLanding(entries), [entries]);
  const [trackHeight, setTrackHeight] = useState(0);
  const [target, setTarget] = useState<{ sequence: number; pinned: boolean }>();
  const scrub = useRef<Scrub>(undefined);
  const current = useSyncExternalStore(position.subscribe, position.read, position.read);
  const { scopeStart, totalEvents } = window;
  const height = Math.max(0, trackHeight - SCRUB_INSET * 2);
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
  const here = target?.sequence ?? current ?? totalEvents;

  const follow = ({ identifier, locationY }: NativeTouchEvent, before?: Scrub) => {
    const touch = { id: String(identifier), y: locationY };
    const next = scrubTo(touch, rail, bookmarks, window, before);
    scrub.current = next;
    if (before?.sequence !== next.sequence) setTarget({ sequence: next.sequence, pinned: false });
  };
  // The lift of the finger that started it, not the responder's release: that one waits for every
  // finger, and its end also comes for a cancelled touch.
  const lift = ({ nativeEvent }: GestureResponderEvent) => {
    const last = scrub.current;
    if (!last || !scrubTouch(last, nativeEvent.changedTouches)) return;
    scrub.current = undefined;
    // The event the card showed, not a new reading: the session may have grown under the finger.
    if (scrubReleased(last) === 'jump') {
      triggerSelectionHaptic();
      onJump(last.sequence);
    } else setTarget({ sequence: last.sequence, pinned: true });
  };
  const move = ({ nativeEvent }: GestureResponderEvent) => {
    const held = scrub.current;
    const touch = held && scrubTouch(held, nativeEvent.changedTouches);
    if (touch) follow(touch, held);
  };
  const cancel = () => {
    scrub.current = undefined;
    setTarget(undefined);
  };
  const step = (by: 1 | -1) => {
    const next = neighbourBookmark(bookmarks, here, by);
    if (next) setTarget({ sequence: next.sequence, pinned: true });
  };

  return (
    <>
      <View
        testID="companion-native-outline-scrubber"
        accessible
        accessibilityRole="adjustable"
        accessibilityLabel="Position in the session"
        accessibilityHint="Swipe up or down for the next or previous bookmark, then press Jump"
        accessibilityValue={{ text: eventPosition(here, window) }}
        accessibilityActions={[{ name: 'increment' }, { name: 'decrement' }]}
        onAccessibilityAction={({ nativeEvent }) =>
          step(nativeEvent.actionName === 'increment' ? 1 : -1)
        }
        style={styles.scrubber}
        onLayout={(event) => setTrackHeight(event.nativeEvent.layout.height)}
        onStartShouldSetResponder={touchesAlone}
        onMoveShouldSetResponder={touchesAlone}
        onResponderTerminationRequest={() => false}
        onResponderGrant={(event) => follow(event.nativeEvent)}
        onResponderMove={move}
        onTouchEnd={lift}
        onResponderTerminate={cancel}
      >
        <View pointerEvents="none" style={styles.track}>
          <ScrubberMarks
            window={window}
            rail={rail}
            bookmarks={bookmarks}
            matches={model.selectedTerm(termKey)?.matches}
          />
          {current !== undefined ? (
            <View style={[styles.current, { top: nativeRailOffset(current, rail) }]} />
          ) : null}
          {target ? (
            <View style={[styles.thumb, { top: nativeRailOffset(target.sequence, rail) }]} />
          ) : null}
        </View>
      </View>
      {target ? (
        <PreviewCard
          sequence={target.sequence}
          pinned={target.pinned}
          trackHeight={trackHeight}
          markTop={SCRUB_INSET + nativeRailOffset(target.sequence, rail)}
          props={props}
          bookmarks={bookmarks}
          landing={landing}
          onDismiss={cancel}
        />
      ) : null}
    </>
  );
}
