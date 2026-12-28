import React, { useMemo, useReducer, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import {
  Methods,
  type NativeProfileInfo,
  type NativeProfileListResult,
  type NativeSessionInfo,
  type NativeSessionSwitchProfileParams,
} from '@farmslot/protocol';
import { nativeObservationQuery } from '@farmslot/protocol/client-cache';
import { resolveNativeQuotaBanner } from '@farmslot/protocol/native-session-models';

import { useResourceQuery } from '../../../hooks/useResourceQuery';
import { getResourceNativeOwnerId } from '../../../lib/resource-cache';
import { colors, radii } from '../../../lib/theme';
import { useConnectionStore } from '../../../store/connection';
import type { NativeSessionWatchesModel } from '../use-native-session-watches';

/** Stops dismissed while the app runs, by chat; a later failed turn shows the banner again. */
const dismissed = new Map<string, string>();

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

function Action(props: {
  testID: string;
  label: string;
  disabled?: boolean;
  primary?: boolean;
  onPress: () => void;
}) {
  return (
    <Pressable
      testID={props.testID}
      accessibilityRole="button"
      accessibilityState={{ disabled: props.disabled ?? false }}
      disabled={props.disabled}
      style={[styles.action, props.primary && styles.primary]}
      onPress={props.onPress}
    >
      <Text style={styles.actionText}>{props.label}</Text>
    </Pressable>
  );
}

/** Loads the machine's accounts only once the person asks to switch. */
function useAccountSwitch(session: NativeSessionInfo) {
  const client = useConnectionStore((state) => state.client);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const nativeOwner = getResourceNativeOwnerId();
  const { executionNodeId } = session;
  const query = useMemo(
    () =>
      open && nativeOwner
        ? nativeObservationQuery<NativeProfileListResult>(
            Methods.NATIVE_PROFILE_LIST,
            { executionNodeId },
            nativeOwner,
          )
        : undefined,
    [open, executionNodeId, nativeOwner],
  );
  const listed = useResourceQuery(query);
  const profiles =
    open && listed.data
      ? listed.data.profiles.filter(
          ({ id, runner, state }) =>
            state === 'active' && runner === session.runner && id !== session.profileId,
        )
      : undefined;
  const run = (work: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    setError('');
    work()
      .catch((cause: unknown) => setError(messageOf(cause)))
      .finally(() => setBusy(false));
  };
  const toggle = () => setOpen((shown) => !shown);
  const choose = (profile: NativeProfileInfo | null) =>
    run(async () => {
      const params: NativeSessionSwitchProfileParams = {
        sessionId: session.id,
        executionNodeId: session.executionNodeId,
        profileId: profile?.id ?? null,
        ...(profile ? { accountContextId: profile.accountContextId } : {}),
      };
      if (!client) throw new Error('Connect to the gateway first');
      await client.request(Methods.NATIVE_SESSION_SWITCH_PROFILE, params);
      setOpen(false);
    });
  return { profiles, busy, error: error || (open && listed.error?.message) || '', toggle, choose };
}

export interface NativeQuotaBannerProps {
  session: NativeSessionInfo;
  watches: Pick<
    NativeSessionWatchesModel,
    'watches' | 'quotaStop' | 'cancel' | 'cancellingId' | 'resumeAtReset' | 'error'
  >;
  disabled?: boolean;
}

/** A chat stopped on its account's usage limit: resume at the reset, switch account, or dismiss. */
export function NativeQuotaBanner({ session, watches, disabled = false }: NativeQuotaBannerProps) {
  const [, rerender] = useReducer((count: number) => count + 1, 0);
  const accounts = useAccountSwitch(session);
  const model = resolveNativeQuotaBanner({
    stop: watches.quotaStop,
    watches: watches.watches,
    dismissedCommandId: dismissed.get(session.id),
    nowMs: Date.now(),
  });
  if (!model || session.workerManaged) return null;
  const { failedCommandId, watchId } = model;
  const blocked = disabled || accounts.busy;
  const error = accounts.error || watches.error;
  return (
    <View testID="companion-native-quota-banner" accessibilityRole="summary" style={styles.banner}>
      <Text style={styles.title}>
        {model.title}
        <Text style={styles.detail}>{` · ${model.detail}`}</Text>
      </Text>
      <View style={styles.actions}>
        {model.canResume ? (
          <Action
            testID="companion-native-quota-resume"
            label="Resume at reset"
            primary
            disabled={blocked}
            onPress={() => watches.resumeAtReset(failedCommandId)}
          />
        ) : null}
        {watchId ? (
          <Action
            testID="companion-native-quota-cancel"
            label="Cancel auto-resume"
            disabled={blocked || watches.cancellingId === watchId}
            onPress={() => watches.cancel(watchId)}
          />
        ) : null}
        <Action
          testID="companion-native-quota-switch"
          label="Switch account"
          disabled={blocked}
          onPress={accounts.toggle}
        />
        <Action
          testID="companion-native-quota-dismiss"
          label="Dismiss"
          onPress={() => {
            dismissed.set(session.id, failedCommandId);
            rerender();
          }}
        />
      </View>
      {accounts.profiles ? (
        <View style={styles.actions}>
          {session.profileId ? (
            <Action
              testID="companion-native-quota-account-default"
              label="Node default"
              disabled={blocked}
              onPress={() => accounts.choose(null)}
            />
          ) : null}
          {accounts.profiles.map((profile) => (
            <Action
              key={profile.id}
              testID={`companion-native-quota-account-${profile.id}`}
              label={profile.scope ? `${profile.id} (${profile.scope})` : profile.id}
              disabled={blocked}
              onPress={() => accounts.choose(profile)}
            />
          ))}
          {!accounts.profiles.length && !session.profileId ? (
            <Text style={styles.detail}>No other account on this machine.</Text>
          ) : null}
        </View>
      ) : null}
      {error ? (
        <Text accessibilityRole="alert" style={styles.error}>
          {error}
        </Text>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  banner: {
    marginHorizontal: 12,
    marginVertical: 4,
    padding: 10,
    gap: 8,
    borderWidth: 1,
    borderRadius: radii.md,
    borderColor: colors.statusWarn,
    backgroundColor: 'rgba(255, 204, 0, 0.12)',
  },
  title: { color: colors.textPrimary, fontSize: 13, fontWeight: '600' },
  detail: { color: colors.textSecondary, fontSize: 13, fontWeight: '400' },
  actions: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  action: {
    minHeight: 36,
    justifyContent: 'center',
    paddingHorizontal: 12,
    borderRadius: radii.sm,
    borderWidth: 1,
    borderColor: colors.borderStrong,
  },
  primary: { borderColor: colors.statusWarn },
  actionText: { color: colors.textPrimary, fontSize: 13, fontWeight: '600' },
  error: { color: colors.statusFail, fontSize: 12 },
});
