import assert from 'node:assert/strict';
import test, { mock } from 'node:test';

import React, { type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { bottomSheetStub } from '../../../components/bottom-sheet.fixtures';
import type { CompanionDraftAttachment } from '../../../lib/native-attachments';

interface PrimitiveProps {
  children?: ReactNode;
  testID?: string;
  onPress?: () => void;
}

const pressHandlers = new Map<string, () => void>();

function primitive(tag: string) {
  return ({ children, testID, onPress }: PrimitiveProps) => {
    if (testID && onPress) pressHandlers.set(testID, onPress);
    return React.createElement(tag, { 'data-testid': testID }, children);
  };
}

mock.module('../../../components/BottomSheet', {
  namedExports: bottomSheetStub(primitive('div')),
});
mock.module('@siteed/audio-studio', {
  namedExports: { useAudioRecorder: () => ({}) },
});
mock.module('expo-camera', {
  namedExports: { CameraView: () => null, useCameraPermissions: () => [null, async () => null] },
});
mock.module('expo-clipboard', {
  namedExports: {
    hasImageAsync: async () => false,
    getImageAsync: async () => null,
    getStringAsync: async () => '',
  },
});
mock.module('expo-file-system/legacy', {
  namedExports: {
    cacheDirectory: 'file:///cache/',
    EncodingType: { Base64: 'base64' },
    deleteAsync: async () => undefined,
    getInfoAsync: async () => ({ exists: false }),
    readAsStringAsync: async () => '',
    writeAsStringAsync: async () => undefined,
  },
});
mock.module('../../../lib/native-pickers', {
  namedExports: {
    isDocumentPickerNativeAvailable: () => true,
    isImagePickerNativeAvailable: () => true,
    launchImageLibrarySafe: async () => ({ canceled: true, assets: [] }),
    pickDocumentsSafe: async () => ({ canceled: true, assets: [] }),
  },
});
mock.module('react-native', {
  namedExports: {
    Image: () => React.createElement('img'),
    Pressable: primitive('button'),
    ScrollView: primitive('div'),
    StyleSheet: { create: (styles: unknown) => styles },
    Text: primitive('span'),
    TextInput: primitive('textarea'),
    View: primitive('div'),
  },
});

test('NativeAttachmentPreviewStrip shows Annotate only for image attachments and invokes callback', async () => {
  pressHandlers.clear();
  const annotated: CompanionDraftAttachment[] = [];
  const { NativeAttachmentPreviewStrip } = await import('./NativeAttachmentBar');

  const imageAtt: CompanionDraftAttachment = {
    attachmentId: 'img-1',
    filename: 'shared-screenshot.png',
    mimeType: 'image/png',
    kind: 'image',
    byteLength: 4096,
    base64: 'iVBORw0KGgo=',
    previewUri: 'file:///tmp/shared-screenshot.png',
    status: 'pending',
    progress: 0,
  };
  const docAtt: CompanionDraftAttachment = {
    attachmentId: 'doc-1',
    filename: 'crash.log',
    mimeType: 'text/plain',
    kind: 'document',
    byteLength: 512,
    base64: 'bG9n',
    status: 'uploaded',
    progress: 1,
  };

  const markup = renderToStaticMarkup(
    React.createElement(NativeAttachmentPreviewStrip, {
      attachments: [imageAtt, docAtt],
      onRemove: () => undefined,
      onRetry: () => undefined,
      onAnnotate: (att) => annotated.push(att),
    }),
  );

  assert.match(markup, /data-testid="companion-native-attachment-annotate-img-1"/);
  assert.doesNotMatch(markup, /data-testid="companion-native-attachment-annotate-doc-1"/);

  pressHandlers.get('companion-native-attachment-annotate-img-1')?.();
  assert.deepEqual(annotated, [imageAtt]);
});
