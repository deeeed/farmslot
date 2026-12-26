import React, { useCallback, useEffect, useReducer, useRef, useState } from 'react';
import { Pressable, StyleSheet, Text } from 'react-native';

import type { NativeSessionInfo } from '@farmslot/protocol';
import {
  canRollOverNativeSession,
  describeNativeSessionRollover,
  listedNativeSession,
  type NativeSessionRollover as Rollover,
  planNativeSessionRollover,
  recentHandoverMessages,
  runNativeSessionRollover,
  StaleNativeSessionRolloverError,
} from '@farmslot/protocol/native-session-models';

import {
  BottomSheet,
  BottomSheetHeader,
  BottomSheetScrollView,
} from '../../../components/BottomSheet';
import { colors, fonts, radii, spacing } from '../../../lib/theme';
import { useConnectionStore } from '../../../store/connection';

import { ContinuationTarget, useContinuationTarget } from './NativeContinuationTarget';
import {
  NativeSessionHealthBanner,
  type NativeSessionHealthBannerProps,
} from './NativeSessionHealthBanner';

const REQUEST_TIMEOUT_MS = 30_000;

/** A version 4 UUID. Hermes has no `crypto`; these name a session and a command, never a secret. */
function randomUUID(): string {
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (slot) => {
    const digit = Math.floor(Math.random() * 16);
    return (slot === 'x' ? digit : (digit % 4) + 8).toString(16);
  });
}

interface RolloverState {
  running: boolean;
  error: string;
  /** Set by the first attempt and kept for the next, so a retry reuses its successor. */
  rollover?: Rollover;
}

/**
 * Rollovers by account and session run, kept while the app runs so reopening a session continues
 * one; a resumed session starts afresh.
 */
const rollovers = new Map<string, RolloverState>();

function useRollover(
  session: NativeSessionInfo,
  sessions: readonly NativeSessionInfo[],
  ready: boolean,
  { target, ready: targetReady }: ReturnType<typeof useContinuationTarget>,
  messages: NativeSessionRolloverProps['messages'],
  onDone: (successor: NativeSessionInfo) => void,
) {
  const client = useConnectionStore((state) => state.client);
  const connected = useConnectionStore((state) => state.status === 'connected');
  const principalId = useConnectionStore((state) => state.principalId);
  const [, rerender] = useReducer((count: number) => count + 1, 0);
  // Absent while the session on screen is only a held copy. A closed one is never writable, and
  // the rollover closes nothing on its word.
  const latest = useRef<NativeSessionInfo | undefined>(undefined);
  latest.current = connected && (ready || session.state === 'closed') ? session : undefined;
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const key = `${principalId ?? ''}:${session.executionNodeId}:${session.id}:${session.generation}`;
  const state = rollovers.get(key);
  // A first attempt needs the session as it is now, and the inventory that names its parent and
  // its lanes; a retry only needs the gateway.
  const current = ready && targetReady && Boolean(listedNativeSession(session, sessions));
  const canRun =
    Boolean(client) && connected && !state?.running && (Boolean(state?.rollover) || current);

  const run = async () => {
    const attempt = rollovers.get(key) ?? { running: false, error: '' };
    if (!client || !canRun || attempt.running) return;
    rollovers.set(key, attempt);
    attempt.running = true;
    attempt.error = '';
    rerender();
    try {
      attempt.rollover ??= planNativeSessionRollover(session, sessions, randomUUID, Date.now(), {
        target,
        messages: recentHandoverMessages(messages),
      });
      const successor = await runNativeSessionRollover(attempt.rollover, {
        request: (method, params) => client.request(method, params, REQUEST_TIMEOUT_MS),
        newId: randomUUID,
        current: () => (alive.current ? latest.current : undefined),
        wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      });
      rollovers.delete(key);
      if (alive.current) onDone(successor);
    } catch (cause) {
      if (cause instanceof StaleNativeSessionRolloverError) attempt.rollover = undefined;
      attempt.error = cause instanceof Error ? cause.message : String(cause);
    } finally {
      attempt.running = false;
      if (alive.current) rerender();
    }
  };
  return {
    // A started plan says where it goes, whatever the sheet was reopened on since.
    summary: state?.rollover
      ? describeNativeSessionRollover(state.rollover.source, sessions, state.rollover.target)
      : describeNativeSessionRollover(session, sessions, target),
    started: Boolean(state?.rollover),
    running: Boolean(state?.running),
    error: state?.error ?? '',
    /** The successor once it started, to open even when a later step fails. */
    ready: state?.rollover?.successor,
    sourceClosed: Boolean(state?.rollover?.sourceClosed),
    canRun,
    run,
  };
}

interface RolloverSheetProps extends Pick<NativeSessionRolloverProps, 'messages'> {
  session: NativeSessionInfo;
  sessions: readonly NativeSessionInfo[];
  visible: boolean;
  ready: boolean;
  onClose: () => void;
  onRolledOver: (successor: NativeSessionInfo) => void;
}

function RolloverSheet(props: RolloverSheetProps) {
  const { session, sessions, messages, visible, ready, onClose, onRolledOver } = props;
  // Opened only once the sheet is gone: iOS refuses a navigation under a closing modal.
  const openOnDismiss = useRef<NativeSessionInfo | undefined>(undefined);
  const finish = (successor: NativeSessionInfo) => {
    openOnDismiss.current = successor;
    onClose();
  };
  const continuation = useContinuationTarget(session, visible);
  const rollover = useRollover(session, sessions, ready, continuation, messages, finish);
  const { summary, running, error, ready: successor } = rollover;
  const close = () => {
    if (running) return;
    // With the old session closed, the new one is the only place left to go.
    if (successor && rollover.sourceClosed) finish(successor);
    else onClose();
  };
  return (
    <BottomSheet
      presentation="modal"
      visible={visible}
      // A rollover under way opens the new session from this sheet.
      dismissible={!running}
      onClose={close}
      onDismiss={() => {
        const next = openOnDismiss.current;
        openOnDismiss.current = undefined;
        if (next) onRolledOver(next);
      }}
      testID="companion-native-session-rollover-sheet"
      backdropTestID="companion-native-session-rollover-backdrop"
      backdropAccessibilityLabel="Close replace session"
      header={
        <BottomSheetHeader
          title={summary.title}
          subtitle={summary.journal ? `${summary.journal} session log` : undefined}
          closeLabel="Close"
          closeTestID="companion-native-session-rollover-close"
          onClose={close}
        />
      }
    >
      <BottomSheetScrollView contentContainerStyle={styles.body}>
        <Text style={styles.target}>{summary.target}</Text>
        <ContinuationTarget continuation={continuation} fixed={rollover.started} />
        {summary.consequences.map((line) => (
          <Text key={line} style={styles.line}>
            {`• ${line}`}
          </Text>
        ))}
        {error ? (
          <Text
            testID="companion-native-session-rollover-error"
            accessibilityRole="alert"
            style={styles.error}
          >
            {error}
          </Text>
        ) : null}
        <Pressable
          testID="companion-native-session-rollover-confirm"
          accessibilityRole="button"
          accessibilityState={{ disabled: !rollover.canRun, busy: running }}
          disabled={!rollover.canRun}
          style={[styles.action, styles.primaryAction, !rollover.canRun && styles.disabled]}
          onPress={() => void rollover.run()}
        >
          <Text style={[styles.actionText, styles.primaryActionText]}>
            {running
              ? 'Replacing…'
              : error
                ? 'Retry'
                : continuation.target
                  ? 'Continue there'
                  : 'Replace session'}
          </Text>
        </Pressable>
        {successor && !running ? (
          <Pressable
            testID="companion-native-session-rollover-open-successor"
            accessibilityRole="button"
            style={styles.action}
            onPress={() => finish(successor)}
          >
            <Text style={styles.actionText}>Open new session</Text>
          </Pressable>
        ) : null}
      </BottomSheetScrollView>
    </BottomSheet>
  );
}

export interface RolloverPanel {
  open: boolean;
  setOpen: (open: boolean) => void;
  /** Opens it. Absent where the session cannot be rolled over from. */
  show?: () => void;
}

/** Whether the roll over sheet is open, for every control that opens it. Another session starts shut. */
export function useRolloverPanel(
  session: NativeSessionInfo | undefined,
  onRolledOver: NativeSessionRolloverProps['onRolledOver'],
): RolloverPanel {
  const key = session ? `${session.executionNodeId}:${session.id}` : '';
  const [openFor, setOpenFor] = useState('');
  const setOpen = useCallback((open: boolean) => setOpenFor(open ? key : ''), [key]);
  const show = useCallback(() => setOpen(true), [setOpen]);
  const offered = Boolean(onRolledOver && session && canRollOverNativeSession(session));
  return {
    open: Boolean(key) && openFor === key,
    setOpen,
    ...(offered ? { show } : {}),
  };
}

export interface NativeSessionRolloverProps extends NativeSessionHealthBannerProps {
  panel: RolloverPanel;
  /** A stopped session shows its resume footer instead of the banner. */
  bannerHidden: boolean;
  /** The caller's sessions, to list the child lanes left open. */
  sessions: readonly NativeSessionInfo[];
  /** The conversation on screen; its last messages go into the handover. */
  messages: Parameters<typeof recentHandoverMessages>[0];
  /** The session on screen is current, not a held copy. */
  ready: boolean;
  /** Opens the successor. Absent where the session cannot be rolled over from. */
  onRolledOver?: (successor: NativeSessionInfo) => void;
}

function SessionRollover({
  session,
  sessions,
  messages,
  panel: { open, setOpen, show },
  bannerHidden,
  ready,
  onRolledOver,
  ...banner
}: NativeSessionRolloverProps & { session: NativeSessionInfo }): React.JSX.Element {
  return (
    <>
      {bannerHidden ? null : (
        <NativeSessionHealthBanner {...banner} session={session} onRollOver={show} />
      )}
      {/* Outside the banner: closing the old session hides that before the rollover is done. */}
      {onRolledOver ? (
        <RolloverSheet
          session={session}
          sessions={sessions}
          messages={messages}
          visible={open}
          ready={ready}
          onClose={() => setOpen(false)}
          onRolledOver={onRolledOver}
        />
      ) : null}
    </>
  );
}

/** The session health banner with its Replace session action, and the sheet that confirms and runs it. */
export function NativeSessionRollover(props: NativeSessionRolloverProps) {
  const { session } = props;
  return session ? (
    <SessionRollover
      key={`${session.executionNodeId}:${session.id}`}
      {...props}
      session={session}
    />
  ) : null;
}

const styles = StyleSheet.create({
  body: {
    paddingHorizontal: spacing.xl,
    paddingBottom: spacing.lg,
    gap: spacing.md,
  },
  target: {
    color: colors.textSecondary,
    fontSize: fonts.sizeSm,
  },
  line: {
    color: colors.textPrimary,
    fontSize: fonts.sizeSm,
    lineHeight: 18,
  },
  error: {
    color: colors.statusFail,
    fontSize: fonts.sizeSm,
    lineHeight: 18,
  },
  action: {
    minHeight: 44,
    paddingHorizontal: spacing.lg,
    justifyContent: 'center',
    alignItems: 'center',
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.borderStrong,
  },
  primaryAction: {
    backgroundColor: colors.bgCardHover,
  },
  disabled: {
    opacity: 0.5,
  },
  actionText: {
    color: colors.textPrimary,
    fontSize: fonts.sizeSm,
  },
  primaryActionText: {
    fontWeight: '700',
  },
});
