import { memo, useMemo, useState } from 'react';
import { Pressable, Text } from 'react-native';

import { type NativeSessionInfo, nativeSessionSkills } from '@farmslot/protocol';

import { nativeStyles as styles } from '../styles/native-conversation.styles';

import { NativeSkillsSheet } from './NativeSkillsSheet';

/**
 * Header chip opening the searchable Skills browser sheet. Supports per-row direct Run as well as
 * multi-select loading into the draft for the next turn or the rest of the session.
 */
export const NativeSkillsButton = memo(function NativeSkillsButton({
  session,
  disabled,
  onInsert,
  onLoadForSession,
  onRun,
}: {
  session: NativeSessionInfo;
  disabled: boolean;
  onInsert: (names: readonly string[]) => void;
  onLoadForSession: (names: readonly string[]) => void;
  /** Optional direct-send handler; when omitted by callers, Run prefills the composer via `onInsert`. */
  onRun?: (name: string, args?: string) => void;
}) {
  const skills = useMemo(() => nativeSessionSkills(session), [session]);
  const [open, setOpen] = useState(false);
  if (!skills.length) return null;
  return (
    <>
      <Pressable
        testID="companion-native-skills-toggle"
        accessibilityRole="button"
        accessibilityLabel={`Skills: ${skills.length} available`}
        disabled={disabled}
        style={[styles.artifactsBadge, disabled && styles.disabled]}
        onPress={() => setOpen(true)}
      >
        <Text style={styles.artifactsBadgeText}>Skills ({skills.length})</Text>
      </Pressable>
      <NativeSkillsSheet
        visible={open}
        skills={skills}
        onClose={() => setOpen(false)}
        onInsert={onInsert}
        onLoadForSession={onLoadForSession}
        onRun={onRun}
      />
    </>
  );
});
