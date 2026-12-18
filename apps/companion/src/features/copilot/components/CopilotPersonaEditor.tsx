import { useState } from 'react';
import { Pressable, StyleSheet, Text, TextInput, View } from 'react-native';

import {
  type CopilotConfigureParams,
  type CopilotRuntimeSession,
  DEFAULT_COPILOT_DISPLAY_NAME,
  parseCopilotPersonaUpdate,
} from '@farmslot/protocol';

import { colors, fonts, radii, spacing } from '../../../lib/theme';
import { copilotStyles as styles } from '../styles/copilot.styles';

/** Display name and pinned startup skills, saved through `copilot.configure`. */
export function CopilotPersonaEditor({
  runtime,
  disabled,
  saving,
  onSave,
}: {
  runtime: Pick<CopilotRuntimeSession, 'displayName' | 'pinnedSkills'> | null;
  disabled: boolean;
  saving: boolean;
  onSave: (update: Pick<CopilotConfigureParams, 'displayName' | 'pinnedSkills'>) => void;
}) {
  const [name, setName] = useState(runtime?.displayName ?? '');
  const [skills, setSkills] = useState((runtime?.pinnedSkills ?? []).join(' '));
  const [error, setError] = useState('');
  const save = () => {
    const pinned = skills
      .split(/[\s,]+/)
      .map((skill) => skill.replace(/^\//, ''))
      .filter(Boolean);
    try {
      // Same validator as the gateway; a rejection is operator input to correct, shown inline.
      const update = parseCopilotPersonaUpdate({
        displayName: name.trim() ? name : null,
        pinnedSkills: pinned.length ? pinned : null,
      });
      setError('');
      onSave(update);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  };
  const editable = !disabled && !saving;
  return (
    <View
      testID="companion-copilot-persona"
      style={[styles.alwaysOnCard, styles.alwaysOnCardEmbedded]}
    >
      <Text style={styles.alwaysOnSectionLabel}>Persona</Text>
      <TextInput
        testID="companion-copilot-persona-name"
        style={personaStyles.input}
        editable={editable}
        value={name}
        onChangeText={setName}
        placeholder={DEFAULT_COPILOT_DISPLAY_NAME}
        placeholderTextColor={colors.textMuted}
        maxLength={64}
      />
      <TextInput
        testID="companion-copilot-persona-skills"
        style={personaStyles.input}
        editable={editable}
        autoCapitalize="none"
        autoCorrect={false}
        value={skills}
        onChangeText={setSkills}
        placeholder="Pinned startup skills, e.g. review brainstorm"
        placeholderTextColor={colors.textMuted}
      />
      {error ? <Text style={styles.error}>{error}</Text> : null}
      <Pressable
        testID="companion-copilot-persona-save"
        accessibilityRole="button"
        disabled={!editable}
        style={[styles.button, !editable && styles.buttonDisabled]}
        onPress={save}
      >
        <Text style={styles.buttonText}>Save persona</Text>
      </Pressable>
    </View>
  );
}

const personaStyles = StyleSheet.create({
  input: {
    backgroundColor: colors.bgCard,
    borderRadius: radii.md,
    color: colors.textPrimary,
    fontFamily: fonts.mono,
    fontSize: fonts.sizeSm,
    paddingHorizontal: spacing.sm,
    paddingVertical: spacing.xs,
  },
});
