import * as Clipboard from 'expo-clipboard';
import React, { useState } from 'react';
import { Pressable, Text, TextInput, View } from 'react-native';

import { readPairingLinkInput } from '../../../lib/pairing-link-input';
import { colors } from '../../../lib/theme';
import { connectionStyles as styles } from '../styles/native-connection.styles';

import { OptionHeader } from './OptionHeader';

/** Pairs from a `farmslot://pair` link: one tap from the clipboard, or typed into the field. */
export function PasteLinkCard({
  disabled,
  onPair,
}: {
  disabled: boolean;
  onPair: (payload: string) => void;
}) {
  const [draft, setDraft] = useState('');
  const [problem, setProblem] = useState<string | null>(null);
  const submit = (text: string) => {
    const link = readPairingLinkInput(text);
    setProblem(link.ok ? null : link.message);
    if (!link.ok) return;
    // The link holds a single-use code: do not leave it on screen once it is used.
    setDraft('');
    onPair(link.payload);
  };
  const paste = async () => {
    try {
      submit(await Clipboard.getStringAsync());
    } catch {
      // The system refused the clipboard read; the field below still accepts the link.
      setProblem('Companion could not read the clipboard. Paste the link into the field instead.');
    }
  };
  const typed = draft.trim().length > 0;
  return (
    <View style={styles.card}>
      <OptionHeader
        icon="link-outline"
        title="Paste a pairing link"
        hint="Copy the link under the QR, or run farmslot pair --link."
      />
      <TextInput
        testID="companion-connection-link-input"
        accessibilityLabel="Pairing link"
        placeholder="farmslot://pair?payload=…"
        placeholderTextColor={colors.textMuted}
        value={draft}
        onChangeText={(next) => {
          setDraft(next);
          setProblem(null);
        }}
        onSubmitEditing={() => submit(draft)}
        style={styles.input}
        autoCapitalize="none"
        autoCorrect={false}
        returnKeyType="go"
        editable={!disabled}
      />
      {problem ? (
        <Text
          testID="companion-connection-link-error"
          accessibilityLiveRegion="polite"
          style={styles.error}
        >
          {problem}
        </Text>
      ) : null}
      <Pressable
        testID="companion-connection-link-submit"
        accessibilityRole="button"
        accessibilityState={{ disabled }}
        style={[styles.secondaryButton, disabled && styles.disabled]}
        disabled={disabled}
        onPress={() => (typed ? submit(draft) : void paste())}
      >
        <Text style={styles.secondaryButtonText}>
          {typed ? 'Pair with this link' : 'Paste link from clipboard'}
        </Text>
      </Pressable>
    </View>
  );
}
