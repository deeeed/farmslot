import React, { useState } from 'react';
import { Pressable, Text, View } from 'react-native';

import type { LeadMode, NativeSessionInfo } from '@farmslot/protocol';
import {
  findLead,
  leadCandidates,
  leadEnded,
  leadSessionLabel,
  type LeadSessions,
  pinnedLead,
} from '@farmslot/review-dispatch';

import {
  BottomSheet,
  BottomSheetHeader,
  BottomSheetScrollView,
} from '../../../components/BottomSheet';
import { operatorPrefs } from '../../../lib/operator-prefs';
import { useFeatureFlagsStore } from '../../../store/feature-flags';
import { messageOf } from '../home-connection';
import { homeStyles as styles } from '../styles/progress-home.styles';

function Option({
  testID,
  label,
  detail,
  selected,
  disabled,
  onPress,
}: {
  testID: string;
  label: string;
  detail: string;
  selected: boolean;
  disabled: boolean;
  onPress: () => void;
}) {
  return (
    <Pressable
      testID={testID}
      accessibilityRole="radio"
      accessibilityLabel={`${label}. ${detail}`}
      accessibilityState={{ checked: selected, disabled }}
      disabled={disabled}
      style={[styles.card, selected && styles.pillSelected, disabled && styles.disabled]}
      onPress={onPress}
    >
      <Text style={styles.title}>{label}</Text>
      <Text style={styles.text}>{detail}</Text>
    </Pressable>
  );
}

function PinnedChats({
  lead,
  sessions,
  disabled,
  onPin,
}: {
  lead: LeadMode;
  sessions: LeadSessions;
  disabled: boolean;
  onPin: (session: NativeSessionInfo) => void;
}) {
  const chats = leadCandidates(sessions);
  const pinned = findLead(lead, sessions);
  return (
    <View testID="lead-mode-chats" style={styles.stack}>
      {leadEnded(lead, sessions) ? (
        <Text accessibilityRole="alert" style={styles.warn}>
          {pinned ? leadSessionLabel(pinned) : 'The pinned chat'} has ended. Choose another.
        </Text>
      ) : null}
      {chats.map((session) => (
        <Option
          key={`${session.executionNodeId}:${session.id}`}
          testID={`lead-mode-chat-${session.id}`}
          label={leadSessionLabel(session)}
          detail={[session.runner, session.model, session.state].filter(Boolean).join(' · ')}
          selected={session === pinned}
          disabled={disabled}
          onPress={() => onPin(session)}
        />
      ))}
      {chats.length ? null : (
        <Text style={styles.muted}>No open chat to pin. Start one in Sessions first.</Text>
      )}
    </View>
  );
}

/** Who answers a plain message, saved with the operator's preferences on the gateway. */
export function LeadModeSheet({
  visible,
  lead,
  sessions,
  onClose,
}: {
  visible: boolean;
  lead: LeadMode;
  sessions: LeadSessions;
  onClose: () => void;
}) {
  const copilotOn = useFeatureFlagsStore((state) => state.flags.copilot);
  const [choosing, setChoosing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const leave = () => {
    setChoosing(false);
    setError('');
    onClose();
  };
  // Closed while it saves, the sheet could not say that the save failed.
  const close = () => {
    if (!saving) leave();
  };
  const save = async (next: LeadMode) => {
    setSaving(true);
    setError('');
    try {
      await operatorPrefs.save({ 'lead.mode': next });
      leave();
    } catch (failure) {
      setError(`Lead Mode was not saved: ${messageOf(failure)}`);
    } finally {
      setSaving(false);
    }
  };
  const pinned = lead.mode === 'pinned';
  return (
    <BottomSheet
      visible={visible}
      presentation="modal"
      dismissible={!saving}
      testID="lead-mode-sheet"
      accessibilityLabel="Lead Mode"
      onClose={close}
      header={
        <BottomSheetHeader
          title="Lead Mode"
          subtitle="Who gets the plain messages you send from Home"
          onClose={close}
          closeTestID="lead-mode-close"
        />
      }
    >
      <BottomSheetScrollView contentContainerStyle={styles.sheetBody}>
        <Option
          testID="lead-mode-copilot"
          label="Built-in Co-Pilot · Lazy"
          detail={
            copilotOn
              ? '$0 while idle. It wakes on your first message.'
              : 'The Co-Pilot is turned off in Settings.'
          }
          selected={lead.mode === 'copilot'}
          disabled={saving || !copilotOn}
          onPress={() => void save({ mode: 'copilot' })}
        />
        <Option
          testID="lead-mode-pinned"
          label="Pinned Session"
          detail={pinned ? (lead.label ?? 'A chat you already run') : 'A chat you already run'}
          selected={pinned}
          disabled={saving}
          onPress={() => setChoosing((open) => !open)}
        />
        {choosing || pinned ? (
          <PinnedChats
            lead={lead}
            sessions={sessions}
            disabled={saving}
            onPin={(session) => void save(pinnedLead(session))}
          />
        ) : null}
        <Option
          testID="lead-mode-off"
          label="Off"
          detail="No lead. A message starts a new chat."
          selected={lead.mode === 'off'}
          disabled={saving}
          onPress={() => void save({ mode: 'off' })}
        />
        {error ? (
          <Text accessibilityRole="alert" style={styles.error}>
            {error}
          </Text>
        ) : null}
      </BottomSheetScrollView>
    </BottomSheet>
  );
}
