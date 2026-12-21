import type { Href } from 'expo-router';
import { memo, type ReactNode, useMemo } from 'react';
import { Linking, Pressable, type StyleProp, Text, type TextStyle, View } from 'react-native';

import { dropTextLinkParts } from '@farmslot/protocol';
import { nativeMessageCopyLabel } from '@farmslot/protocol/client-cache';

import { openResolvedDropLink, resolveActionableDropLink } from '../../../lib/clip-link';
import { toast } from '../../../lib/feedback';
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

export async function openMessageLink(
  href: string,
  deps?: {
    gatewayUrl?: string | null;
    pushRoute?: (route: Href) => void;
    openExternal?: (url: string) => Promise<unknown>;
    onError?: (title: string, message: string) => void;
  },
) {
  try {
    const gatewayUrl =
      deps?.gatewayUrl !== undefined
        ? deps.gatewayUrl
        : (await import('../../../store/connection')).useConnectionStore.getState().gatewayUrl;
    const router = deps?.pushRoute ? undefined : (await import('expo-router')).router;
    const pushRoute = deps?.pushRoute ?? ((route: Href) => router!.push(route));
    const openExternal = deps?.openExternal ?? ((url: string) => Linking.openURL(url));
    const result = await openResolvedDropLink(href, {
      gatewayUrl: gatewayUrl ?? undefined,
      pushRoute,
      openExternal,
    });
    if (!result.ok) {
      (deps?.onError ?? toast.error)('Could not open link', result.error);
    }
  } catch (error) {
    (deps?.onError ?? toast.error)('Could not open link', (error as Error).message);
  }
}

/**
 * Split selectable messages once. Farmslot view and drop links stay in the current app.
 */
export const NativeLinkedText = memo(function NativeLinkedText({
  text,
  style,
}: {
  text: string;
  style: StyleProp<TextStyle>;
}) {
  const parts = useMemo(() => dropTextLinkParts(text), [text]);
  return (
    <Text selectable style={style}>
      {parts.map(({ text: run, href }, index) =>
        href && Boolean(resolveActionableDropLink(href)) ? (
          <Text
            key={index}
            testID="companion-native-link"
            accessibilityRole="link"
            style={styles.link}
            onPress={() => void openMessageLink(href)}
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
