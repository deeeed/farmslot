import { memo, useMemo, useState } from 'react';
import { Modal, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';

import { type NativeSessionInfo, nativeSessionSkillNames } from '@farmslot/protocol';

import { nativeStyles as styles } from '../styles/native-conversation.styles';

/**
 * Header chip listing the session's advertised skills. The chosen skills go into the draft as
 * `/skill` tokens for this turn, or as one message that keeps them loaded for the session.
 */
export const NativeSkillsButton = memo(function NativeSkillsButton({
  session,
  disabled,
  onInsert,
  onLoadForSession,
}: {
  session: NativeSessionInfo;
  disabled: boolean;
  onInsert: (names: readonly string[]) => void;
  onLoadForSession: (names: readonly string[]) => void;
}) {
  const skills = useMemo(() => nativeSessionSkillNames(session), [session]);
  const [open, setOpen] = useState(false);
  const [chosen, setChosen] = useState<readonly string[]>([]);
  if (!skills.length) return null;
  const close = () => {
    setOpen(false);
    setChosen([]);
  };
  const toggle = (name: string) =>
    setChosen((current) =>
      current.includes(name) ? current.filter((item) => item !== name) : [...current, name],
    );
  const apply = (action: (names: readonly string[]) => void) => {
    action(chosen);
    close();
  };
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
      {open ? (
        <Modal transparent visible animationType="fade" onRequestClose={close}>
          <View style={styles.historyShade}>
            <View testID="companion-native-skills-sheet" style={styles.artifactsSheet}>
              <View style={styles.artifactsSheetHeader}>
                <Text style={styles.heading}>Skills ({chosen.length} chosen)</Text>
                <Pressable
                  testID="companion-native-skills-close"
                  accessibilityRole="button"
                  style={styles.compactAction}
                  onPress={close}
                >
                  <Text style={styles.compactActionText}>Close</Text>
                </Pressable>
              </View>
              <ScrollView contentContainerStyle={[styles.slashMenuList, skillStyles.wrap]}>
                {skills.map((name) => {
                  const selected = chosen.includes(name);
                  return (
                    <Pressable
                      key={name}
                      testID={`companion-native-skill-${name}`}
                      accessibilityRole="checkbox"
                      accessibilityState={{ checked: selected }}
                      style={[styles.slashPill, selected && styles.slashPillActive]}
                      onPress={() => toggle(name)}
                    >
                      <Text style={styles.slashPillCommand}>/{name}</Text>
                    </Pressable>
                  );
                })}
              </ScrollView>
              <View style={styles.headerControlsRow}>
                <Pressable
                  testID="companion-native-skills-insert"
                  accessibilityRole="button"
                  disabled={!chosen.length}
                  style={[styles.compactAction, !chosen.length && styles.disabled]}
                  onPress={() => apply(onInsert)}
                >
                  <Text style={styles.compactActionText}>Use this turn</Text>
                </Pressable>
                <Pressable
                  testID="companion-native-skills-session"
                  accessibilityRole="button"
                  disabled={!chosen.length}
                  style={[styles.compactAction, !chosen.length && styles.disabled]}
                  onPress={() => apply(onLoadForSession)}
                >
                  <Text style={styles.compactActionText}>Keep for session</Text>
                </Pressable>
              </View>
            </View>
          </View>
        </Modal>
      ) : null}
    </>
  );
});

const skillStyles = StyleSheet.create({ wrap: { flexWrap: 'wrap' } });
