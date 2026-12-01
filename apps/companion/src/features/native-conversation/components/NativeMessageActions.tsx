import { memo, type ReactNode, useMemo } from 'react';
import {
  Alert,
  Linking,
  Pressable,
  type StyleProp,
  Text,
  type TextStyle,
  View,
} from 'react-native';

import { nativeMessageCopyLabel, textLinkParts } from '@farmslot/protocol/client-cache';

import { nativeStyles as styles } from '../styles/native-conversation.styles';
import { useCopyText } from '../use-copy-text';

/** Compact copy action for explicitly expanded tool/plan disclosures. */
export function NativeCopyButton({
  id,
  text,
  action = 'Copy',
  testID = 'companion-native-copy',
}: {
  /** The message and part copied; feedback belongs to it, not to whatever row shows it next. */
  id: string;
  text: string;
  /** The label before a copy: what gets copied. */
  action?: string;
  testID?: string;
}) {
  const { copied, copy } = useCopyText(id, text);
  return (
    <Pressable
      testID={testID}
      accessibilityRole="button"
      hitSlop={8}
      style={styles.inlineAction}
      onPress={() => void copy()}
    >
      <Text style={styles.inlineActionText}>{nativeMessageCopyLabel(copied, action)}</Text>
    </Pressable>
  );
}

/**
 * Compact chat message container that supports long-press copy and a VoiceOver
 * "Copy message" accessibility action without burning a Copy button row or
 * swallowing focus on nested controls (Show all, Edit, diff disclosures).
 */
export function NativeCopyableCard({
  id,
  text,
  roleLabel,
  testID,
  isUser = false,
  footer,
  children,
}: {
  id: string;
  text: string;
  roleLabel: string;
  testID?: string;
  isUser?: boolean;
  /** Interactive controls kept as direct siblings outside the long-press body wrapper. */
  footer?: ReactNode;
  children: ReactNode;
}) {
  const { copied, copy } = useCopyText(id, text);
  return (
    <View testID={testID} style={[styles.card, isUser && styles.user]}>
      <Pressable
        accessibilityLabel={`${roleLabel} message`}
        accessibilityHint="Long press to copy message"
        accessibilityActions={[{ name: 'copy', label: 'Copy message' }]}
        onAccessibilityAction={(event) => {
          if (event.nativeEvent.actionName === 'copy') void copy();
        }}
        delayLongPress={400}
        onLongPress={() => void copy()}
        style={styles.cardHeaderRow}
      >
        <Text style={styles.cardRole}>{roleLabel}</Text>
        {copied !== undefined ? (
          <Text testID="companion-native-copy-feedback" style={styles.copyFeedback}>
            {copied ? 'Copied' : 'Copy failed'}
          </Text>
        ) : null}
      </Pressable>
      <Pressable accessible={false} delayLongPress={400} onLongPress={() => void copy()}>
        {children}
      </Pressable>
      {footer}
    </View>
  );
}

/** Opens an http(s) address in the phone's browser; a refusal is shown, not dropped. */
function openWebLink(href: string) {
  Linking.openURL(href).catch((error: Error) => Alert.alert('Could not open link', error.message));
}

/**
 * Selectable message text whose http(s) addresses open in the browser. The text is split
 * once per text, not on every render of the row.
 */
export const NativeLinkedText = memo(function NativeLinkedText({
  text,
  style,
}: {
  text: string;
  style: StyleProp<TextStyle>;
}) {
  const parts = useMemo(() => textLinkParts(text), [text]);
  return (
    <Text selectable style={style}>
      {parts.map(({ text: run, href }, index) =>
        href ? (
          <Text
            key={index}
            testID="companion-native-link"
            accessibilityRole="link"
            style={styles.link}
            onPress={() => openWebLink(href)}
          >
            {run}
          </Text>
        ) : (
          run
        ),
      )}
    </Text>
  );
});
