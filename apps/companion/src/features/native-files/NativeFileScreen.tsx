import { Stack, useRouter } from 'expo-router';
import { Linking, Platform, Pressable, Text, View } from 'react-native';
import WebView from 'react-native-webview';

import { dropRoute } from '../../lib/clip-link';
import { nativeHtmlNavigation, webViewTapped } from '../../lib/document-html';
import { toast } from '../../lib/feedback';
import { nativeFileRouteParams, nativeLinkedFileLocation } from '../../lib/native-workspace-target';
import { useConnectionStore } from '../../store/connection';
import { FileMarkdownPreview } from '../../t3/features/files/FileMarkdownPreview';
import { SourceFileSurface } from '../../t3/features/files/SourceFileSurface';
import { resolveMarkdownLinkPresentation } from '../../t3/lib/markdownLinks';
import { fileLinkLabel } from '../../t3/shared/fileLinks';

import { nativeFileStyles as styles } from './styles/native-file.styles';
import { nativeMarkdownTextStyle } from './native-markdown-style';
import type { useNativeFileController } from './use-native-file-controller';

type Screen = ReturnType<typeof useNativeFileController>;

/** One file of a native session's folder: highlighted source at a line, or rendered Markdown or HTML. */
export function NativeFileScreen({ viewModel: vm, actions }: Screen) {
  const router = useRouter();
  const title = vm.path ? fileLinkLabel({ path: vm.path, line: vm.line }, new Map()) : 'File';
  const openLink = (href: string) => {
    const route = dropRoute(href, useConnectionStore.getState().gatewayUrl);
    if (route) return router.push(route);
    const link = resolveMarkdownLinkPresentation(href);
    if (link.kind === 'external')
      Linking.openURL(link.href).catch((error: Error) =>
        toast.error('Could not open link', error.message),
      );
    if (link.kind !== 'file' || !vm.route || !vm.path) return;
    const location = nativeLinkedFileLocation(href, vm.resolvedPath ?? vm.path, vm.route.cwd);
    if (!location) {
      toast.warn('Cannot open this file', 'Use a file path supported by this session.');
      return;
    }
    router.push({
      pathname: '/native-file',
      params: { ...nativeFileRouteParams({ ...vm.route.target, cwd: vm.route.cwd }, location) },
    });
  };
  return (
    <View testID="companion-screen-native-file" style={styles.container}>
      <Stack.Screen options={{ title }} />
      <View style={styles.bar}>
        <Text testID="companion-native-file-path" numberOfLines={1} style={styles.path}>
          {vm.path}
          {vm.line ? `:${vm.line}` : ''}
        </Text>
        {vm.previewKind !== 'source' ? (
          <Pressable
            testID="companion-native-file-markdown-toggle"
            accessibilityRole="button"
            style={styles.toggle}
            onPress={() => actions.setMode(vm.mode === 'rendered' ? 'raw' : 'rendered')}
          >
            <Text style={styles.toggleText}>{vm.mode === 'rendered' ? 'Raw' : 'Rendered'}</Text>
          </Pressable>
        ) : null}
        {vm.mode !== 'rendered' ? (
          <Pressable
            testID="companion-native-file-select"
            accessibilityRole="button"
            accessibilityState={{ selected: vm.selectable }}
            style={styles.toggle}
            onPress={() => actions.setSelectable(!vm.selectable)}
          >
            <Text style={styles.toggleText}>{vm.selectable ? 'Done' : 'Select'}</Text>
          </Pressable>
        ) : null}
      </View>
      {vm.content === undefined ? (
        <Text style={vm.status === 'error' ? styles.error : styles.muted}>
          {vm.status === 'error' ? (vm.error ?? 'Could not read the file.') : 'Loading file…'}
        </Text>
      ) : vm.mode === 'rendered' && vm.previewKind === 'html' ? (
        <WebView
          testID="companion-native-file-html"
          source={{ html: vm.htmlPage, baseUrl: vm.htmlBaseUrl }}
          // Every URL reaches the decision below; none falls through to the system opener.
          originWhitelist={['*']}
          javaScriptEnabled={false}
          allowFileAccess={false}
          setSupportMultipleWindows={false}
          onShouldStartLoadWithRequest={(request) => {
            const tapped = webViewTapped(request, Platform.OS);
            const next = nativeHtmlNavigation(request.url, tapped, vm.htmlBaseUrl);
            if (next.kind === 'open') openLink(next.href);
            return next.kind === 'document';
          }}
          onLoad={actions.onHtmlRendered}
          style={styles.htmlPage}
        />
      ) : vm.mode === 'rendered' ? (
        <FileMarkdownPreview
          markdown={vm.content}
          textStyle={nativeMarkdownTextStyle}
          onLinkPress={openLink}
          onRendered={actions.onMarkdownRendered}
        />
      ) : (
        <SourceFileSurface
          contents={vm.content}
          path={vm.path ?? ''}
          initialLine={vm.line}
          selectable={vm.selectable}
          onRendered={actions.onSourceRendered}
          onDebug={actions.onSourceDebug}
        />
      )}
    </View>
  );
}
