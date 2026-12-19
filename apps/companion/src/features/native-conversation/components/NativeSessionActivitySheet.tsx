// Live Activity Inspector: what the open native session is running, waiting on, queued, and watching.
import { memo, type ReactNode, useMemo } from 'react';
import { Pressable, Text, View } from 'react-native';

import {
  deriveNativeSessionActivity,
  formatNativeActivityElapsed,
  type NativeActivityQueued,
  type NativeActivityRequest,
  type NativeActivityTool,
  type NativeActivityWatch,
} from '@farmslot/protocol';

import { BottomSheet, BottomSheetScrollView } from '../../../components/BottomSheet';
import { useSharedClock } from '../../../hooks/useSharedClock';
import { activityStyles as styles } from '../styles/native-activity.styles';
import { nativeStyles } from '../styles/native-conversation.styles';
import type { useNativeConversationController } from '../use-native-conversation-controller';
import type { NativeSessionWatchesModel } from '../use-native-session-watches';

type Screen = ReturnType<typeof useNativeConversationController>;

export interface NativeSessionActivitySheetProps {
  vm: Screen['viewModel'];
  watches: NativeSessionWatchesModel;
  /** Present when the running turn can be interrupted. */
  onInterrupt?: () => void;
  /** Interrupts the running turn so the steerable queued message is delivered next. */
  onSteer?: () => void;
  controlsDisabled: boolean;
  onClose: () => void;
}

function ActionButton({
  testID,
  label,
  hint,
  danger,
  disabled,
  onPress,
}: {
  testID: string;
  label: string;
  hint: string;
  danger?: boolean;
  disabled: boolean;
  onPress: () => void;
}) {
  return (
    <Pressable
      testID={testID}
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityHint={hint}
      accessibilityState={{ disabled }}
      disabled={disabled}
      hitSlop={4}
      style={[styles.action, danger && styles.actionDanger, disabled && styles.disabled]}
      onPress={onPress}
    >
      <Text style={[styles.actionText, danger && styles.actionDangerText]}>{label}</Text>
    </Pressable>
  );
}

function Section({
  title,
  count,
  children,
}: {
  title: string;
  count: number;
  children: ReactNode;
}) {
  if (count === 0) return null;
  return (
    <View style={styles.section}>
      <Text style={styles.sectionTitle}>{`${title} (${count})`}</Text>
      {children}
    </View>
  );
}

function ToolRow({ tool }: { tool: NativeActivityTool }) {
  return (
    <View testID={`native-activity-tool-${tool.key}`} style={styles.row}>
      <View style={styles.rowHeader}>
        <Text numberOfLines={1} style={styles.rowTitle}>
          {tool.title ?? tool.name}
        </Text>
        <Text style={styles.elapsed}>{formatNativeActivityElapsed(tool.elapsedMs)}</Text>
      </View>
      {tool.command ? (
        <Text selectable style={styles.mono}>
          {tool.command}
        </Text>
      ) : null}
      {tool.outputTail ? (
        <Text selectable style={styles.tail}>
          {tool.hiddenOutputLines > 0
            ? `... ${tool.hiddenOutputLines} earlier lines\n${tool.outputTail}`
            : tool.outputTail}
        </Text>
      ) : null}
    </View>
  );
}

function RequestRow({ request }: { request: NativeActivityRequest }) {
  return (
    <View testID={`native-activity-request-${request.id}`} style={[styles.row, styles.rowBlocked]}>
      <View style={styles.rowHeader}>
        <Text style={styles.kind}>{request.kind}</Text>
        <Text numberOfLines={2} style={styles.rowTitle}>
          {request.title}
        </Text>
        <Text style={styles.elapsed}>{formatNativeActivityElapsed(request.elapsedMs)}</Text>
      </View>
      {request.detail ? <Text style={styles.detail}>{request.detail}</Text> : null}
      {request.command ? (
        <Text selectable style={styles.mono}>
          {request.command}
        </Text>
      ) : null}
    </View>
  );
}

function QueuedRow({
  item,
  disabled,
  onSteer,
}: {
  item: NativeActivityQueued;
  disabled: boolean;
  onSteer?: () => void;
}) {
  return (
    <View testID={`native-activity-queued-${item.commandId}`} style={styles.row}>
      <View style={styles.rowHeader}>
        <Text numberOfLines={3} style={styles.rowTitle}>
          {item.preview}
        </Text>
        {item.steerable && onSteer ? (
          <ActionButton
            testID="native-activity-steer"
            label="Steer"
            hint="Interrupts the current turn and sends this message"
            disabled={disabled}
            onPress={onSteer}
          />
        ) : null}
      </View>
      <Text style={styles.detail}>{item.blockedBy}</Text>
    </View>
  );
}

function WatchRow({
  watch,
  cancelling,
  onCancel,
}: {
  watch: NativeActivityWatch;
  cancelling: boolean;
  onCancel: (watchId: string) => void;
}) {
  return (
    <View testID={`native-activity-watch-${watch.id}`} style={styles.row}>
      <View style={styles.rowHeader}>
        <Text numberOfLines={1} style={styles.rowTitle}>
          {watch.label}
        </Text>
        {watch.dueInMs !== undefined ? (
          <Text style={styles.elapsed}>{`in ${formatNativeActivityElapsed(watch.dueInMs)}`}</Text>
        ) : null}
        <ActionButton
          testID="native-activity-cancel-watch"
          label={cancelling ? 'Cancelling' : 'Cancel'}
          hint="Stops this watch from waking the session"
          danger
          disabled={cancelling}
          onPress={() => onCancel(watch.id)}
        />
      </View>
      {watch.summary !== watch.label ? (
        <Text selectable style={styles.mono}>
          {watch.summary}
        </Text>
      ) : null}
    </View>
  );
}

/** Bottom sheet over the conversation; elapsed and due times tick only while it is open. */
export const NativeSessionActivitySheet = memo(function NativeSessionActivitySheet({
  vm,
  watches,
  onInterrupt,
  onSteer,
  controlsDisabled,
  onClose,
}: NativeSessionActivitySheetProps) {
  const nowMs = useSharedClock(1_000, true);
  const { session, events, commands, requests, localCommands } = vm;
  const activity = useMemo(
    () =>
      deriveNativeSessionActivity({
        session,
        events,
        receipts: commands,
        pendingRequests: requests,
        watches: watches.watches,
        localCommand: localCommands,
        nowMs,
      }),
    [session, events, commands, requests, watches.watches, localCommands, nowMs],
  );
  const { inFlightTools, pendingRequests, queuedCommands, activeWatches, pill } = activity;
  const empty = pill.activeCount === 0 && pill.watchCount === 0;
  return (
    <BottomSheet
      presentation="modal"
      visible
      onClose={onClose}
      testID="native-session-activity-sheet"
      backdropTestID="native-session-activity-backdrop"
      backdropAccessibilityLabel="Close live activity"
      sheetStyle={styles.sheet}
      header={
        <View style={nativeStyles.artifactsSheetHeader}>
          <Text style={nativeStyles.heading}>Live activity</Text>
          <Pressable
            testID="native-session-activity-close"
            accessibilityRole="button"
            style={nativeStyles.compactAction}
            onPress={onClose}
          >
            <Text style={nativeStyles.compactActionText}>Close</Text>
          </Pressable>
        </View>
      }
    >
      <BottomSheetScrollView contentContainerStyle={nativeStyles.artifactsSheetList}>
        {onInterrupt ? (
          <View style={styles.sectionHeader}>
            <Text style={styles.detail}>{`Session ${session?.state ?? 'running'}`}</Text>
            <ActionButton
              testID="native-activity-interrupt"
              label="Interrupt"
              hint="Stops the running turn"
              danger
              disabled={controlsDisabled}
              onPress={onInterrupt}
            />
          </View>
        ) : null}
        {empty ? <Text style={styles.empty}>Nothing running, queued, or scheduled.</Text> : null}
        <Section title="Running" count={inFlightTools.length}>
          {inFlightTools.map((tool) => (
            <ToolRow key={tool.key} tool={tool} />
          ))}
        </Section>
        <Section title="Waiting on you" count={pendingRequests.length}>
          {pendingRequests.map((request) => (
            <RequestRow key={request.id} request={request} />
          ))}
        </Section>
        <Section title="Queued" count={queuedCommands.length}>
          {queuedCommands.map((item) => (
            <QueuedRow
              key={item.commandId}
              item={item}
              disabled={controlsDisabled}
              onSteer={onSteer}
            />
          ))}
        </Section>
        <Section title="Watches" count={activeWatches.length}>
          {activeWatches.map((watch) => (
            <WatchRow
              key={watch.id}
              watch={watch}
              cancelling={watches.cancellingId === watch.id}
              onCancel={watches.cancel}
            />
          ))}
        </Section>
        {watches.error ? <Text style={styles.error}>{watches.error}</Text> : null}
      </BottomSheetScrollView>
    </BottomSheet>
  );
});
