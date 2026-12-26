import { memo, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import { Pressable, StyleSheet, Text } from 'react-native';

import {
  canSetNativeSessionModel,
  isNativeSessionBetweenTurns,
  Methods,
  type NativeSessionInfo,
  type NativeSessionSetModelResult,
} from '@farmslot/protocol';
import { nativeModelChange, nativeModelPicker } from '@farmslot/review-dispatch';

import {
  BottomSheet,
  BottomSheetHeader,
  BottomSheetScrollView,
} from '../../../components/BottomSheet';
import { compactModelName } from '../../../lib/native-provider-icon';
import { readErrorMessage } from '../../../lib/resource-read-status';
import { colors, fonts, radii, spacing } from '../../../lib/theme';
import { useConnectionStore } from '../../../store/connection';
import { heldConnectionCurrent } from '../../../store/held-connection';
import { ReviewDispatchPicker } from '../../review-dispatch/ReviewDispatchPicker';
import { nativeStyles } from '../styles/native-conversation.styles';
import { useNativeTargetCatalog } from '../use-native-target-catalog';

interface ModelSheetProps {
  session: NativeSessionInfo;
  onChanged: (session: NativeSessionInfo) => void;
  onClose: () => void;
}

/** Mounted with each opening, so the choices always start on what the session uses now. */
function ModelSheet({ session, onChanged, onClose }: ModelSheetProps) {
  const client = useConnectionStore((state) => state.client);
  const connected = useConnectionStore((state) => state.status === 'connected');
  const catalog = useNativeTargetCatalog(true);
  const { runner, model, effort, executionNodeId } = session;
  const picker = useMemo(
    () => nativeModelPicker(catalog.data, { runner, model, effort, executionNodeId }),
    [catalog.data, runner, model, effort, executionNodeId],
  );
  const initial = useMemo(() => picker?.selection, [picker]);
  const [, rerender] = useReducer((count: number) => count + 1, 0);
  const [saving, setSaving] = useState(false);
  // A second tap can come before the sheet redraws as saving.
  const inFlight = useRef(false);
  const [error, setError] = useState('');
  const betweenTurns = isNativeSessionBetweenTurns(session);
  const change =
    picker?.selection && initial && picker.valid
      ? nativeModelChange(initial, picker.selection)
      : undefined;
  const canApply = Boolean(client && connected && betweenTurns && change && !saving);

  const apply = async () => {
    if (!client || !canApply || inFlight.current) return;
    inFlight.current = true;
    setSaving(true);
    setError('');
    try {
      const result = await client.request<NativeSessionSetModelResult>(
        Methods.NATIVE_SESSION_SET_MODEL,
        { sessionId: session.id, executionNodeId, ...change },
      );
      onChanged(result.session);
      onClose();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      setSaving(false);
      inFlight.current = false;
    }
  };
  const shownError = error || readErrorMessage(catalog, heldConnectionCurrent());

  return (
    <BottomSheet
      presentation="modal"
      visible
      dismissible={!saving}
      onClose={onClose}
      testID="companion-native-model-sheet"
      backdropTestID="companion-native-model-backdrop"
      backdropAccessibilityLabel="Close model and effort"
      header={
        <BottomSheetHeader
          title="Model and effort"
          closeLabel="Close"
          closeTestID="companion-native-model-close"
          onClose={onClose}
        />
      }
    >
      <BottomSheetScrollView contentContainerStyle={styles.body}>
        {picker ? (
          <ReviewDispatchPicker
            model={picker}
            review={false}
            discover={false}
            disabled={saving || !betweenTurns}
            testID="companion-native-model"
            onChange={rerender}
          />
        ) : (
          <Text style={styles.line}>
            {!catalog.data
              ? 'Loading models…'
              : catalog.data.sessionTargets
                ? `${runner} is not available on this machine.`
                : 'Update the gateway to change the model of a chat.'}
          </Text>
        )}
        <Text style={styles.line}>
          {betweenTurns
            ? 'The runner stops. Resume the conversation to continue it on the new setting.'
            : 'Wait for the current turn to finish before changing the model.'}
        </Text>
        {shownError ? (
          <Text
            testID="companion-native-model-error"
            accessibilityRole="alert"
            style={styles.error}
          >
            {shownError}
          </Text>
        ) : null}
        <Pressable
          testID="companion-native-model-apply"
          accessibilityRole="button"
          accessibilityState={{ disabled: !canApply, busy: saving }}
          disabled={!canApply}
          style={[styles.action, !canApply && styles.disabled]}
          onPress={() => void apply()}
        >
          <Text style={styles.actionText}>{saving ? 'Changing…' : 'Apply'}</Text>
        </Pressable>
      </BottomSheetScrollView>
    </BottomSheet>
  );
}

/** Header chip with the session's model and effort, which opens the sheet to change them. */
export const NativeSessionModelButton = memo(function NativeSessionModelButton({
  session,
}: {
  session: NativeSessionInfo;
}) {
  const [open, setOpen] = useState(false);
  // The answer stands in until the next session read carries the same setting.
  const [saved, setSaved] = useState<NativeSessionInfo>();
  useEffect(() => setSaved(undefined), [session.id, session.model, session.effort]);
  if (!canSetNativeSessionModel(session)) return null;
  const shown =
    saved && (saved.model !== session.model || saved.effort !== session.effort) ? saved : session;
  const label = [
    compactModelName(shown.observedModel ?? shown.model) ?? 'Default model',
    shown.effort,
  ]
    .filter(Boolean)
    .join(' · ');
  return (
    <>
      <Pressable
        testID="companion-native-model-toggle"
        accessibilityRole="button"
        accessibilityLabel={`Change model or effort: ${label}`}
        style={nativeStyles.artifactsBadge}
        onPress={() => setOpen(true)}
      >
        <Text style={nativeStyles.artifactsBadgeText}>{`${label} ▾`}</Text>
      </Pressable>
      {open ? (
        <ModelSheet session={shown} onChanged={setSaved} onClose={() => setOpen(false)} />
      ) : null}
    </>
  );
});

const styles = StyleSheet.create({
  body: { gap: spacing.md, paddingHorizontal: spacing.xl, paddingBottom: spacing.lg },
  line: { color: colors.textPrimary, fontSize: fonts.sizeSm, lineHeight: 18 },
  error: { color: colors.statusFail, fontSize: fonts.sizeSm, lineHeight: 18 },
  action: {
    minHeight: 44,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.borderStrong,
    backgroundColor: colors.bgCardHover,
  },
  disabled: { opacity: 0.5 },
  actionText: { color: colors.textPrimary, fontSize: fonts.sizeSm, fontWeight: '700' },
});
