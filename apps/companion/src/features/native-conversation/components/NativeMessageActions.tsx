import type { Href } from 'expo-router';
import { memo, type ReactNode, useMemo } from 'react';
import { Linking, Pressable, type StyleProp, Text, type TextStyle, View } from 'react-native';

import { dropTextLinkParts } from '@farmslot/protocol';
import {
  nativeMessageCopyLabel,
  type NativeUserMessageOrigin,
} from '@farmslot/protocol/client-cache';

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
 * Compact chat message container. Long press replies to the message, with Copy in its header;
 * where no reply can be sent, long press copies. Both are VoiceOver actions on the header, so
 * nested controls (Show all, Edit, diff disclosures) keep their focus.
 */
export function NativeCopyableCard({
  id,
  text,
  roleLabel,
  testID,
  origin,
  prose = false,
  onReply,
  footer,
  children,
}: {
  id: string;
  text: string;
  roleLabel: string;
  testID?: string;
  /** Who sent a message in the operator's position; absent on everything else. */
  origin?: NativeUserMessageOrigin['kind'];
  /** Plain text on the page, without a card around it: the agent's replies. */
  prose?: boolean;
  onReply?: () => void;
  /** Interactive controls kept as direct siblings outside the long-press body wrapper. */
  footer?: ReactNode;
  children: ReactNode;
}) {
  const { copied, copy } = useCopyText(id, text);
  const onLongPress = onReply ?? (() => void copy());
  const relay = origin !== undefined && origin !== 'operator';
  return (
    <View
      testID={testID}
      style={[styles.card, prose && styles.prose, origin && (relay ? styles.relay : styles.user)]}
    >
      <View style={styles.cardHeaderRow}>
        <Pressable
          accessibilityLabel={`${roleLabel} message`}
          accessibilityHint={onReply ? 'Long press to reply' : 'Long press to copy message'}
          accessibilityActions={[
            ...(onReply ? [{ name: 'reply', label: 'Reply to message' }] : []),
            { name: 'copy', label: 'Copy message' },
          ]}
          onAccessibilityAction={(event) => {
            if (event.nativeEvent.actionName === 'copy') void copy();
            if (event.nativeEvent.actionName === 'reply') onReply?.();
          }}
          delayLongPress={400}
          onLongPress={onLongPress}
          style={styles.cardHeaderLabel}
        >
          <Text
            style={[
              styles.cardRole,
              origin && styles.authorBadge,
              relay && styles.authorBadgeRelay,
            ]}
          >
            {roleLabel}
          </Text>
        </Pressable>
        {onReply && copied === undefined ? (
          <Pressable
            testID="companion-native-copy-message"
            accessibilityRole="button"
            accessibilityLabel="Copy message"
            hitSlop={8}
            onPress={() => void copy()}
          >
            <Text style={styles.cardRole}>Copy</Text>
          </Pressable>
        ) : null}
        {copied !== undefined ? (
          <Text testID="companion-native-copy-feedback" style={styles.copyFeedback}>
            {copied ? 'Copied' : 'Copy failed'}
          </Text>
        ) : null}
      </View>
      <Pressable
        testID="companion-native-message-body"
        accessible={false}
        delayLongPress={400}
        onLongPress={onLongPress}
      >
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
