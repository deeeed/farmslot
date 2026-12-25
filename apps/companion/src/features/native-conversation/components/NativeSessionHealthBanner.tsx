import React, { memo, useCallback, useReducer, useRef, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import type { NativeSessionInfo } from '@farmslot/protocol';
import type { NativeContextFillMetrics } from '@farmslot/protocol/client-cache';
import {
  buildNativeSessionHandoverBrief,
  dismissNativeSessionHealthBanner,
  type NativeSessionHealthDismissal,
} from '@farmslot/protocol/native-session-models';

import { colors, radii, tabularNums } from '../../../lib/theme';

import {
  type CompanionSessionHealthBannerModel,
  resolveCompanionSessionHealthBannerModel,
} from './native-session-health-banner-model';
import { NativeSessionHealthSheet } from './NativeSessionHealthSheet';

export interface NativeSessionHealthBannerProps {
  session: NativeSessionInfo | undefined;
  contextFill: NativeContextFillMetrics | null;
  /** Absent when the session cannot take input. */
  onCompact?: () => void;
  /** Opens the launcher for a fresh session in the same workspace. */
  onNewSessionHere?: () => void;
  /** Asks to continue in a fresh session and close this one. */
  onRollOver?: () => void;
}

const TONE_BG = {
  warn: 'rgba(255, 204, 0, 0.12)',
  critical: 'rgba(255, 68, 68, 0.14)',
} as const;
const TONE_TINT = { warn: colors.statusWarn, critical: colors.statusFail } as const;

/** Session-scoped snoozes, kept while the app runs so reopening a session keeps its pill. */
const snoozedBySession = new Map<string, NativeSessionHealthDismissal>();

function useSessionSnooze(sessionId: string | undefined) {
  const [, rerender] = useReducer((count: number) => count + 1, 0);
  const snooze = useCallback((dismissal: NativeSessionHealthDismissal | undefined) => {
    if (!dismissal) return;
    snoozedBySession.set(dismissal.sessionId, dismissal);
    rerender();
  }, []);
  return [sessionId ? snoozedBySession.get(sessionId) : undefined, snooze] as const;
}

interface SurfaceProps {
  model: CompanionSessionHealthBannerModel;
  onOpenSheet: () => void;
  onCompact?: () => void;
  onSnooze: () => void;
  onRollOver?: () => void;
}

function RollOverAction({ model, onRollOver }: Pick<SurfaceProps, 'model' | 'onRollOver'>) {
  if (!onRollOver) return null;
  return (
    <Pressable
      testID="companion-native-session-rollover-open"
      accessibilityRole="button"
      accessibilityHint="Asks before starting a fresh session and closing this one"
      style={styles.action}
      onPress={onRollOver}
    >
      <Text style={styles.actionText}>{model.rollOverLabel}</Text>
    </Pressable>
  );
}

function HealthPill({ model, onOpenSheet, onRollOver }: SurfaceProps) {
  const tint = TONE_TINT[model.tone];
  return (
    <View style={styles.pillRow}>
      <Pressable
        testID="companion-native-session-health-pill"
        accessibilityRole="button"
        accessibilityLabel={`${model.pillLabel}, ${model.detailLabel}. ${model.accessibilityDescription} Tap for details.`}
        style={[styles.pill, { borderColor: tint, backgroundColor: TONE_BG[model.tone] }]}
        onPress={onOpenSheet}
      >
        <View style={[styles.dot, { backgroundColor: tint }]} />
        <Text style={[styles.pillText, { color: tint }]}>{model.pillLabel}</Text>
      </Pressable>
      {model.tone === 'critical' ? <RollOverAction model={model} onRollOver={onRollOver} /> : null}
    </View>
  );
}

function HealthStrip({ model, onOpenSheet, onCompact, onSnooze, onRollOver }: SurfaceProps) {
  const critical = model.tone === 'critical';
  const tint = TONE_TINT[model.tone];
  return (
    <View
      testID="companion-native-session-health-banner"
      accessibilityRole={critical ? 'alert' : 'summary'}
      style={[styles.strip, { borderColor: tint, backgroundColor: TONE_BG[model.tone] }]}
    >
      <Pressable
        testID="companion-native-session-health-summary"
        accessibilityRole="button"
        accessibilityLabel={`${model.accessibilityDescription} Tap for details.`}
        style={styles.summary}
        onPress={onOpenSheet}
      >
        <View style={[styles.dot, { backgroundColor: tint }]} />
        <Text numberOfLines={1} ellipsizeMode="tail" style={styles.summaryText}>
          <Text style={[styles.metricText, { color: tint }]}>{model.pillLabel}</Text>
          <Text style={styles.detailText}>{` · ${model.detailLabel}`}</Text>
        </Text>
      </Pressable>
      <View style={styles.actions}>
        {model.showCompact ? (
          <Pressable
            testID="companion-native-session-health-compact"
            accessibilityRole="button"
            style={styles.action}
            onPress={onCompact}
          >
            <Text style={styles.actionText}>Compact</Text>
          </Pressable>
        ) : null}
        <RollOverAction model={model} onRollOver={onRollOver} />
        <Pressable
          testID="companion-native-session-health-handover"
          accessibilityRole="button"
          accessibilityHint="Explains what the brief does before anything is copied"
          style={[styles.action, { borderColor: tint }]}
          onPress={onOpenSheet}
        >
          <Text style={[styles.actionText, styles.primaryActionText]}>Copy handover brief</Text>
        </Pressable>
        <Pressable
          testID="companion-native-session-health-dismiss"
          accessibilityRole="button"
          accessibilityHint={
            critical
              ? 'Collapses this alert into a red pill for this session'
              : 'Collapses this alert into a pill until the session turns critical'
          }
          style={styles.action}
          onPress={onSnooze}
        >
          <Text style={styles.actionText}>{model.snoozeLabel}</Text>
        </Pressable>
      </View>
    </View>
  );
}

/**
 * Sheet visibility and what follows it: the copy-then-launch handover, or the rollover sheet. The
 * next screen opens only from this sheet's `onDismiss`, once the modal is gone (iOS refuses a push under a closing modal). A press while a
 * copy is in flight is ignored. A close the user starts cancels a copy still in flight; it runs
 * from `onCloseStart`, before the slide-out, because the sheet's `onClose` comes only after it.
 */
function useHandoverSheet(onNewSessionHere: (() => void) | undefined) {
  const [sheetOpen, setSheetOpen] = useState(false);
  const [copyFailed, setCopyFailed] = useState(false);
  const attempt = useRef(0);
  const busy = useRef(false);
  const afterDismiss = useRef<(() => void) | undefined>(undefined);

  const open = () => {
    setCopyFailed(false);
    setSheetOpen(true);
  };
  const cancel = () => {
    attempt.current += 1;
    busy.current = false;
    afterDismiss.current = undefined;
  };
  const close = () => {
    cancel();
    setSheetOpen(false);
  };
  const closeThen = (next: () => void) => {
    close();
    afterDismiss.current = next;
  };
  const confirm = (brief: string) => {
    if (busy.current) return;
    busy.current = true;
    const current = ++attempt.current;
    // Loaded on press, so rendering the banner never loads the native clipboard module.
    void import('expo-clipboard')
      .then((clipboard) => clipboard.setStringAsync(brief))
      .then(
        (copied) => {
          if (current !== attempt.current) return;
          setCopyFailed(!copied);
          if (!copied) {
            busy.current = false;
            return;
          }
          afterDismiss.current = onNewSessionHere;
          busy.current = Boolean(onNewSessionHere);
          setSheetOpen(false);
        },
        // A failed copy keeps the sheet open, with the retry prompt on the button.
        () => {
          if (current !== attempt.current) return;
          busy.current = false;
          setCopyFailed(true);
        },
      );
  };
  const onDismiss = () => {
    busy.current = false;
    const next = afterDismiss.current;
    afterDismiss.current = undefined;
    next?.();
  };
  return { sheetOpen, copyFailed, open, close, closeThen, cancel, confirm, onDismiss };
}

type SessionBannerProps = NativeSessionHealthBannerProps & { session: NativeSessionInfo };

interface EligibleBannerProps extends Omit<SessionBannerProps, 'contextFill'> {
  model: CompanionSessionHealthBannerModel;
  snooze: (dismissal: NativeSessionHealthDismissal | undefined) => void;
}

/**
 * The banner while it shows. Mounted only then, so a session that recovers drops its sheet and
 * any handover still pending instead of launching on a later close.
 */
function EligibleHealthBanner({
  session,
  model,
  snooze,
  onCompact,
  onNewSessionHere,
  onRollOver,
}: EligibleBannerProps) {
  const sheet = useHandoverSheet(onNewSessionHere);
  const snoozeHere = () => {
    snooze(dismissNativeSessionHealthBanner(model.tone, session.id));
    sheet.close();
  };
  const compactFromSheet = onCompact
    ? () => {
        sheet.close();
        onCompact();
      }
    : undefined;
  // A pill short of critical stays a bare pill, so its rollover action is in the sheet.
  const rollOverFromSheet =
    onRollOver && model.displayState === 'collapsed' && model.tone !== 'critical'
      ? () => sheet.closeThen(onRollOver)
      : undefined;
  const Surface = model.displayState === 'collapsed' ? HealthPill : HealthStrip;
  // The sheet stays a sibling of the strip or pill, so snoozing from it never remounts it mid-close.
  return (
    <>
      <Surface
        model={model}
        onOpenSheet={sheet.open}
        onCompact={onCompact}
        onSnooze={snoozeHere}
        onRollOver={onRollOver}
      />
      <NativeSessionHealthSheet
        visible={sheet.sheetOpen}
        model={model}
        copyFailed={sheet.copyFailed}
        onCloseStart={sheet.cancel}
        onClose={sheet.close}
        onDismiss={sheet.onDismiss}
        onConfirmHandover={() =>
          sheet.confirm(buildNativeSessionHandoverBrief(session, model.evaluation))
        }
        onCompact={model.showCompact ? compactFromSheet : undefined}
        onRollOver={rollOverFromSheet}
        onSnooze={snoozeHere}
      />
    </>
  );
}

/** One session's banner. Keyed by session id, so a switch drops its sheet and any copy in flight. */
function SessionHealthBanner({ contextFill, ...props }: SessionBannerProps) {
  const [dismissal, snooze] = useSessionSnooze(props.session.id);
  const model = resolveCompanionSessionHealthBannerModel({
    session: props.session,
    contextFill,
    dismissal,
    canCompact: Boolean(props.onCompact),
    canStartHere: Boolean(props.onNewSessionHere),
    now: Date.now(),
  });
  return model ? <EligibleHealthBanner {...props} model={model} snooze={snooze} /> : null;
}

/**
 * Compact single-line amber/red health strip for a full context or a very large log. A growing log
 * alone is a pill, and age or spend alone shows nothing; a snooze keeps the pill for the rest of the session until it turns
 * critical. Copy handover brief, the summary and the pill open a sheet that explains before acting.
 */
export const NativeSessionHealthBanner = memo(function NativeSessionHealthBanner(
  props: NativeSessionHealthBannerProps,
) {
  const { session } = props;
  return session ? <SessionHealthBanner key={session.id} {...props} session={session} /> : null;
});

const styles = StyleSheet.create({
  pillRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    marginHorizontal: 12,
    marginVertical: 2,
  },
  pill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 9,
    paddingVertical: 3,
    borderRadius: radii.pill,
    borderWidth: 1,
  },
  pillText: {
    fontSize: 11,
    fontWeight: '600',
    ...tabularNums,
  },
  strip: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: 6,
    marginHorizontal: 12,
    marginVertical: 3,
    paddingHorizontal: 8,
    paddingVertical: 5,
    borderWidth: 1,
    borderRadius: 8,
  },
  summary: {
    flexGrow: 1,
    flexShrink: 1,
    // Keep the health metric visible when large system text forces actions onto a second row.
    minWidth: 110,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
  },
  dot: {
    width: 6,
    height: 6,
    borderRadius: radii.pill,
    flexShrink: 0,
  },
  summaryText: {
    flex: 1,
    minWidth: 0,
    fontSize: 11,
    lineHeight: 15,
    color: colors.textPrimary,
  },
  metricText: {
    fontWeight: '600',
    ...tabularNums,
  },
  detailText: {
    color: colors.textSecondary,
  },
  actions: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: 4,
    flexShrink: 0,
  },
  action: {
    paddingHorizontal: 7,
    paddingVertical: 3,
    borderRadius: 6,
    borderWidth: 1,
    borderColor: colors.borderStrong,
  },
  actionText: {
    color: colors.textPrimary,
    fontSize: 11,
    lineHeight: 14,
  },
  primaryActionText: {
    fontWeight: '600',
  },
});
