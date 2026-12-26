import * as Clipboard from 'expo-clipboard';
import { useRouter } from 'expo-router';
import { memo, useCallback } from 'react';
import { Linking } from 'react-native';

import { parseChatSessionMentionLink } from '@farmslot/protocol';

import { recordNativeMarkdown } from '../../farmslot/native-render-proof';
import { dropRoute } from '../../lib/clip-link';
import { toast } from '../../lib/feedback';
import {
  nativeFileLocation,
  nativeFileRouteParams,
  type NativeWorkspaceTarget,
} from '../../lib/native-workspace-target';
import { nativeSessionHref } from '../../lib/sessions-screen';
import { useConnectionStore } from '../../store/connection';
import {
  fileChipClipboardPath,
  fileChipMenu,
  resolveFileChipTarget,
} from '../../t3/features/threads/fileChipMenu';
import { resolveMarkdownLinkPresentation } from '../../t3/lib/markdownLinks';
import { SelectableMarkdownText } from '../../t3/native/SelectableMarkdownText';

import { useChatSessionMentionLink } from './chat-session-mentions';
import { nativeMarkdownTextStyle } from './native-markdown-style';
import { useInlineFileLinkFilter } from './workspace-file-links';

function copy(text: string) {
  Clipboard.setStringAsync(text).catch((error: Error) =>
    toast.error('Could not copy', error.message),
  );
}

/**
 * A message's markdown, drawn natively. File links become chips that open the file viewer at
 * their line. Drop and session links (inline code naming a session too) stay in the app and
 * other web links open in the browser.
 */
export const NativeMarkdown = memo(function NativeMarkdown({
  text,
  entryKey,
  workspace,
}: {
  text: string;
  /** The timeline entry, for proofs. */
  entryKey: string;
  /** Present when the conversation can read its session's files. */
  workspace?: NativeWorkspaceTarget;
}) {
  const router = useRouter();
  const inlineCodeLink = useChatSessionMentionLink();
  const inlineFileLinkFilter = useInlineFileLinkFilter();
  const openFile = useCallback(
    (href: string) => {
      const location = workspace && nativeFileLocation(href, workspace.cwd);
      if (!workspace || !location) {
        toast.warn('Cannot open this file', 'Use a file path supported by this session.');
        return;
      }
      router.push({
        pathname: '/native-file',
        params: { ...nativeFileRouteParams(workspace, location) },
      });
    },
    [router, workspace],
  );
  const onLinkPress = useCallback(
    (href: string) => {
      const route = dropRoute(href, useConnectionStore.getState().gatewayUrl);
      if (route) return router.push(route);
      const session = parseChatSessionMentionLink(href);
      if (session) return router.push(nativeSessionHref(session));
      const link = resolveMarkdownLinkPresentation(href);
      if (link.kind === 'file') openFile(href);
      else if (link.kind === 'external' || link.href)
        Linking.openURL(link.kind === 'external' ? link.href : link.href!).catch((error: Error) =>
          toast.error('Could not open link', error.message),
        );
    },
    [openFile, router],
  );
  const fileContextMenu = useCallback(
    (href: string) => {
      const target = resolveFileChipTarget(href, workspace?.cwd);
      return target
        ? fileChipMenu(target, Boolean(workspace && nativeFileLocation(href, workspace.cwd)))
        : undefined;
    },
    [workspace],
  );
  const onFileContextMenuAction = useCallback(
    (href: string, actionId: string) => {
      const target = resolveFileChipTarget(href, workspace?.cwd);
      if (actionId === 'open-file') openFile(href);
      else if (target && (actionId === 'copy-full-path' || actionId === 'copy-relative-path')) {
        const path = fileChipClipboardPath(target, actionId);
        if (path) copy(path);
      }
    },
    [openFile, workspace?.cwd],
  );
  const sessionId = workspace?.sessionId;
  const onRendered = useCallback(
    (rendered: Parameters<typeof recordNativeMarkdown>[2]) => {
      if (sessionId) recordNativeMarkdown(sessionId, entryKey, rendered);
    },
    [sessionId, entryKey],
  );
  return (
    <SelectableMarkdownText
      testID="companion-native-markdown"
      markdown={text}
      textStyle={nativeMarkdownTextStyle}
      onLinkPress={onLinkPress}
      inlineCodeLink={inlineCodeLink}
      inlineFileLinkFilter={inlineFileLinkFilter}
      fileContextMenu={fileContextMenu}
      onFileContextMenuAction={onFileContextMenuAction}
      onRendered={onRendered}
    />
  );
});
