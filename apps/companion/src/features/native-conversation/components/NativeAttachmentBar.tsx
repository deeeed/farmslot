import { type RecordingConfig, useAudioRecorder } from '@siteed/audio-studio';
import { CameraView, useCameraPermissions } from 'expo-camera';
import * as Clipboard from 'expo-clipboard';
import * as FileSystem from 'expo-file-system/legacy';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Image,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';

import {
  formatNativeAttachmentBytes,
  type NativeMultimodalCapabilities,
  nativeMultimodalSummary,
} from '@farmslot/protocol';

import { ensureMicrophonePermission } from '../../../lib/audio-permissions';
import {
  companionAttachmentKindBadge,
  type CompanionDraftAttachment,
  readAndDeleteRecordedAudio,
  stopAndDeleteRecording,
  stripDataUriPrefix,
  utf8ToBase64,
} from '../../../lib/native-attachments';
import { colors, fonts, radii, spacing } from '../../../lib/theme';

export interface NativeAttachmentPayloadInput {
  filename: string;
  mimeType?: string;
  base64: string;
  previewUri?: string;
}

export function NativeAttachmentPreviewStrip({
  attachments,
  onRemove,
  onRetry,
}: {
  attachments: readonly CompanionDraftAttachment[];
  onRemove: (attachmentId: string) => void;
  onRetry: (attachmentId: string) => void;
}) {
  if (!attachments.length) return null;
  return (
    <ScrollView
      horizontal
      showsHorizontalScrollIndicator={false}
      testID="companion-native-attachment-strip"
      contentContainerStyle={styles.strip}
    >
      {attachments.map((att) => (
        <View
          key={att.attachmentId}
          testID={`companion-native-attachment-chip-${att.attachmentId}`}
          style={[styles.chip, att.status === 'error' && styles.chipError]}
        >
          {att.kind === 'image' && (att.previewUri || att.base64) ? (
            <Image
              source={{
                uri: att.previewUri ?? `data:${att.mimeType};base64,${att.base64}`,
              }}
              style={styles.thumb}
            />
          ) : (
            <View style={styles.badge}>
              <Text style={styles.badgeText}>{companionAttachmentKindBadge(att)}</Text>
            </View>
          )}
          <View style={styles.chipMeta}>
            <Text numberOfLines={1} style={styles.chipName}>
              {att.filename}
            </Text>
            <Text
              numberOfLines={1}
              style={[styles.chipSub, att.status === 'error' && styles.errorText]}
            >
              {att.status === 'uploading'
                ? `Uploading ${Math.round(att.progress * 100)}%`
                : att.status === 'error'
                  ? (att.error ?? 'Upload failed')
                  : formatNativeAttachmentBytes(att.byteLength)}
            </Text>
          </View>
          {att.status === 'error' ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`Retry ${att.filename}`}
              style={styles.chipAction}
              onPress={() => onRetry(att.attachmentId)}
            >
              <Text style={styles.retryText}>Retry</Text>
            </Pressable>
          ) : null}
          <Pressable
            testID={`companion-native-attachment-remove-${att.attachmentId}`}
            accessibilityRole="button"
            accessibilityLabel={`Remove ${att.filename}`}
            style={styles.chipAction}
            onPress={() => onRemove(att.attachmentId)}
          >
            <Text style={styles.removeText}>×</Text>
          </Pressable>
        </View>
      ))}
    </ScrollView>
  );
}

export function NativeAttachmentPickerModal({
  visible,
  capabilities,
  onClose,
  onAttach,
}: {
  visible: boolean;
  capabilities: NativeMultimodalCapabilities;
  onClose: () => void;
  onAttach: (payload: NativeAttachmentPayloadInput) => void;
}) {
  const [cameraOpen, setCameraOpen] = useState(false);
  const [noteOpen, setNoteOpen] = useState(false);
  const [noteFilename, setNoteFilename] = useState('note.md');
  const [noteBody, setNoteBody] = useState('');
  const [recording, setRecording] = useState(false);
  const [statusError, setStatusError] = useState('');
  const [cameraPermission, requestCameraPermission] = useCameraPermissions();
  const cameraRef = useRef<CameraView>(null);
  const audioRecorder = useAudioRecorder();
  const recordingRef = useRef(false);
  const audioRecorderRef = useRef(audioRecorder);
  audioRecorderRef.current = audioRecorder;

  const canImage = capabilities.supported && capabilities.kinds.includes('image');
  const canAudio = capabilities.supported && capabilities.kinds.includes('audio');
  const canDocument = capabilities.supported && capabilities.kinds.includes('document');

  const deleteTempFile = useCallback(async (fileUri: string) => {
    try {
      await FileSystem.deleteAsync(fileUri, { idempotent: true });
    } catch {
      // Best-effort temp file cleanup on device cache.
    }
  }, []);

  const discardActiveRecording = useCallback(async () => {
    if (!recordingRef.current) return;
    recordingRef.current = false;
    setRecording(false);
    try {
      await stopAndDeleteRecording(audioRecorderRef.current, deleteTempFile);
    } catch {
      // Recorder may already have stopped during modal dismissal/unmount.
    }
  }, [deleteTempFile]);

  useEffect(() => {
    if (!visible && recordingRef.current) {
      void discardActiveRecording();
    }
  }, [visible, discardActiveRecording]);

  useEffect(
    () => () => {
      void discardActiveRecording();
    },
    [discardActiveRecording],
  );

  const closeAll = () => {
    void discardActiveRecording();
    setCameraOpen(false);
    setNoteOpen(false);
    setStatusError('');
    onClose();
  };

  const handlePasteImage = async () => {
    setStatusError('');
    try {
      const hasImage = await Clipboard.hasImageAsync();
      if (!hasImage) {
        setStatusError('No image found on the clipboard.');
        return;
      }
      const image = await Clipboard.getImageAsync({ format: 'png' });
      if (!image?.data) {
        setStatusError('Clipboard image could not be read.');
        return;
      }
      const stripped = stripDataUriPrefix(image.data);
      let previewUri: string | undefined;
      if (FileSystem.cacheDirectory) {
        const cacheUri = `${FileSystem.cacheDirectory}farmslot-att-${Date.now()}.png`;
        try {
          await FileSystem.writeAsStringAsync(cacheUri, stripped.base64, {
            encoding: FileSystem.EncodingType.Base64,
          });
          previewUri = cacheUri;
        } catch {
          // Preview falls back to draft base64 if cache write is unavailable.
        }
      }
      onAttach({
        filename: `clipboard-${Date.now()}.png`,
        mimeType: 'image/png',
        base64: stripped.base64,
        previewUri,
      });
      closeAll();
    } catch (cause) {
      setStatusError(cause instanceof Error ? cause.message : String(cause));
    }
  };

  const handleOpenCamera = async () => {
    setStatusError('');
    const current = cameraPermission?.granted ? cameraPermission : await requestCameraPermission();
    if (!current?.granted) {
      setStatusError('Camera permission is required to take a photo.');
      return;
    }
    setCameraOpen(true);
  };

  const handleCapturePhoto = async () => {
    setStatusError('');
    try {
      const captured = await cameraRef.current?.takePictureAsync({
        base64: true,
        quality: 0.75,
      });
      if (!captured?.base64) {
        setStatusError('Could not capture photo.');
        return;
      }
      onAttach({
        filename: `photo-${Date.now()}.jpg`,
        mimeType: 'image/jpeg',
        base64: captured.base64,
        previewUri: captured.uri,
      });
      closeAll();
    } catch (cause) {
      setStatusError(cause instanceof Error ? cause.message : String(cause));
    }
  };

  const handleToggleAudioRecord = async () => {
    setStatusError('');
    try {
      if (!recordingRef.current) {
        const perm = await ensureMicrophonePermission();
        if (!perm.granted) {
          setStatusError(perm.message);
          return;
        }
        const config: RecordingConfig = {
          sampleRate: 16000,
          channels: 1,
          encoding: 'pcm_16bit',
          output: { primary: { enabled: true } },
        };
        await audioRecorder.startRecording(config);
        recordingRef.current = true;
        setRecording(true);
        return;
      }
      recordingRef.current = false;
      setRecording(false);
      const result = await audioRecorder.stopRecording();
      if (!result?.fileUri) {
        setStatusError('Recorded audio file was not saved.');
        return;
      }
      const base64 = await readAndDeleteRecordedAudio(
        result.fileUri,
        (uri) =>
          FileSystem.readAsStringAsync(uri, {
            encoding: FileSystem.EncodingType.Base64,
          }),
        deleteTempFile,
      );
      onAttach({
        filename: `audio-${Date.now()}.wav`,
        mimeType: 'audio/wav',
        base64,
      });
      closeAll();
    } catch (cause) {
      recordingRef.current = false;
      setRecording(false);
      setStatusError(cause instanceof Error ? cause.message : String(cause));
    }
  };

  const handlePasteClipboardDoc = async () => {
    setStatusError('');
    try {
      const text = await Clipboard.getStringAsync();
      if (!text.trim()) {
        setStatusError('Clipboard text is empty.');
        return;
      }
      onAttach({
        filename: `clipboard-${Date.now()}.txt`,
        mimeType: 'text/plain',
        base64: utf8ToBase64(text),
      });
      closeAll();
    } catch (cause) {
      setStatusError(cause instanceof Error ? cause.message : String(cause));
    }
  };

  const handleSubmitNote = () => {
    setStatusError('');
    if (!noteBody.trim()) {
      setStatusError('Enter text before attaching the document.');
      return;
    }
    const name = noteFilename.trim() || 'note.md';
    onAttach({
      filename: name,
      base64: utf8ToBase64(noteBody),
    });
    setNoteBody('');
    closeAll();
  };

  return (
    <Modal transparent visible={visible} animationType="fade" onRequestClose={closeAll}>
      <View style={styles.backdrop}>
        <View testID="companion-native-attach-modal" style={styles.sheet}>
          <View style={styles.sheetHeader}>
            <Text style={styles.sheetTitle}>Attach to message</Text>
            <Pressable accessibilityRole="button" onPress={closeAll} style={styles.closeBtn}>
              <Text style={styles.closeText}>Close</Text>
            </Pressable>
          </View>
          <Text testID="companion-native-attach-summary" style={styles.summary}>
            {nativeMultimodalSummary(capabilities)}
          </Text>
          {statusError ? (
            <Text testID="companion-native-attach-error" style={styles.errorText}>
              {statusError}
            </Text>
          ) : null}

          {cameraOpen ? (
            <View style={styles.cameraBox}>
              <CameraView ref={cameraRef} style={styles.cameraPreview} facing="back" />
              <View style={styles.sheetRow}>
                <Pressable style={styles.actionBtn} onPress={() => setCameraOpen(false)}>
                  <Text style={styles.actionText}>Cancel</Text>
                </Pressable>
                <Pressable
                  testID="companion-native-camera-capture"
                  style={[styles.actionBtn, styles.primaryBtn]}
                  onPress={() => void handleCapturePhoto()}
                >
                  <Text style={styles.primaryBtnText}>Capture photo</Text>
                </Pressable>
              </View>
            </View>
          ) : noteOpen ? (
            <View style={styles.noteBox}>
              <TextInput
                testID="companion-native-note-filename"
                style={styles.noteInput}
                value={noteFilename}
                onChangeText={setNoteFilename}
                placeholder="note.md"
                placeholderTextColor={colors.textMuted}
              />
              <TextInput
                testID="companion-native-note-body"
                style={[styles.noteInput, styles.noteBody]}
                multiline
                textAlignVertical="top"
                value={noteBody}
                onChangeText={setNoteBody}
                placeholder="Paste logs, JSON, markdown, or notes…"
                placeholderTextColor={colors.textMuted}
              />
              <View style={styles.sheetRow}>
                <Pressable style={styles.actionBtn} onPress={() => setNoteOpen(false)}>
                  <Text style={styles.actionText}>Back</Text>
                </Pressable>
                <Pressable
                  testID="companion-native-note-attach"
                  style={[styles.actionBtn, styles.primaryBtn]}
                  onPress={handleSubmitNote}
                >
                  <Text style={styles.primaryBtnText}>Attach document</Text>
                </Pressable>
              </View>
            </View>
          ) : (
            <View style={styles.options}>
              <Pressable
                testID="companion-native-attach-paste-image"
                accessibilityRole="button"
                disabled={!canImage}
                style={[styles.optionBtn, !canImage && styles.disabled]}
                onPress={() => void handlePasteImage()}
              >
                <Text style={styles.optionTitle}>Paste image from clipboard</Text>
                <Text style={styles.optionHint}>
                  {canImage
                    ? 'Attach a copied screenshot or photo (PNG)'
                    : 'Images unavailable for this model'}
                </Text>
              </Pressable>
              <Pressable
                testID="companion-native-attach-camera"
                accessibilityRole="button"
                disabled={!canImage}
                style={[styles.optionBtn, !canImage && styles.disabled]}
                onPress={() => void handleOpenCamera()}
              >
                <Text style={styles.optionTitle}>Take photo</Text>
                <Text style={styles.optionHint}>
                  {canImage
                    ? 'Capture directly with the camera (JPEG)'
                    : 'Images unavailable for this model'}
                </Text>
              </Pressable>
              <Pressable
                testID="companion-native-attach-audio"
                accessibilityRole="button"
                disabled={!canAudio}
                style={[styles.optionBtn, !canAudio && styles.disabled]}
                onPress={() => void handleToggleAudioRecord()}
              >
                <Text style={styles.optionTitle}>
                  {recording ? 'Stop & attach audio clip' : 'Record audio clip'}
                </Text>
                <Text style={styles.optionHint}>
                  {canAudio
                    ? recording
                      ? 'Recording WAV audio… tap again to attach'
                      : 'Record voice/audio clip directly (WAV)'
                    : 'Audio input is not supported by this runner/model'}
                </Text>
              </Pressable>
              <Pressable
                testID="companion-native-attach-paste-doc"
                accessibilityRole="button"
                disabled={!canDocument}
                style={[styles.optionBtn, !canDocument && styles.disabled]}
                onPress={() => void handlePasteClipboardDoc()}
              >
                <Text style={styles.optionTitle}>Paste clipboard as text document</Text>
                <Text style={styles.optionHint}>
                  {canDocument
                    ? 'Attach clipboard text cleanly as .txt'
                    : 'Documents unavailable for this model'}
                </Text>
              </Pressable>
              <Pressable
                testID="companion-native-attach-note"
                accessibilityRole="button"
                disabled={!canDocument}
                style={[styles.optionBtn, !canDocument && styles.disabled]}
                onPress={() => setNoteOpen(true)}
              >
                <Text style={styles.optionTitle}>Attach markdown / JSON note</Text>
                <Text style={styles.optionHint}>
                  {canDocument
                    ? 'Compose or paste a named .md / .txt / .json file'
                    : 'Documents unavailable for this model'}
                </Text>
              </Pressable>
            </View>
          )}
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  strip: {
    flexDirection: 'row',
    gap: spacing.xs,
    paddingBottom: spacing.xs,
  },
  chip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs + 2,
    paddingHorizontal: spacing.sm,
    paddingVertical: spacing.xs,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.bgCardHover,
    backgroundColor: colors.bgCard,
    maxWidth: 220,
  },
  chipError: {
    borderColor: colors.statusFail,
  },
  thumb: {
    width: 30,
    height: 30,
    borderRadius: 4,
  },
  badge: {
    minWidth: 30,
    height: 30,
    paddingHorizontal: 4,
    borderRadius: 4,
    backgroundColor: colors.bgCardHover,
    alignItems: 'center',
    justifyContent: 'center',
  },
  badgeText: {
    color: colors.accent,
    fontSize: 10,
    fontWeight: '700',
  },
  chipMeta: {
    flexShrink: 1,
    minWidth: 0,
  },
  chipName: {
    color: colors.textPrimary,
    fontSize: fonts.sizeXs,
    fontWeight: '600',
  },
  chipSub: {
    color: colors.textMuted,
    fontSize: 10,
  },
  chipAction: {
    paddingHorizontal: 4,
    paddingVertical: 2,
  },
  retryText: {
    color: colors.accent,
    fontSize: 11,
    fontWeight: '700',
  },
  removeText: {
    color: colors.textMuted,
    fontSize: 16,
    fontWeight: '700',
  },
  backdrop: {
    flex: 1,
    justifyContent: 'flex-end',
    backgroundColor: '#0008',
  },
  sheet: {
    backgroundColor: colors.bgSurface,
    borderTopLeftRadius: radii.lg,
    borderTopRightRadius: radii.lg,
    padding: spacing.lg,
    gap: spacing.sm,
  },
  sheetHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  sheetTitle: {
    color: colors.textPrimary,
    fontSize: fonts.sizeMd,
    fontWeight: '700',
  },
  closeBtn: {
    paddingHorizontal: spacing.sm,
    paddingVertical: spacing.xs,
  },
  closeText: {
    color: colors.accent,
    fontSize: fonts.sizeSm,
    fontWeight: '700',
  },
  summary: {
    color: colors.textMuted,
    fontSize: fonts.sizeXs,
  },
  errorText: {
    color: colors.statusFail,
    fontSize: fonts.sizeXs,
  },
  options: {
    gap: spacing.xs,
  },
  optionBtn: {
    backgroundColor: colors.bgCard,
    borderWidth: 1,
    borderColor: colors.bgCardHover,
    borderRadius: radii.md,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm + 2,
    gap: 2,
  },
  optionTitle: {
    color: colors.textPrimary,
    fontSize: fonts.sizeSm,
    fontWeight: '700',
  },
  optionHint: {
    color: colors.textMuted,
    fontSize: fonts.sizeXs,
  },
  disabled: {
    opacity: 0.45,
  },
  cameraBox: {
    gap: spacing.sm,
  },
  cameraPreview: {
    height: 260,
    borderRadius: radii.md,
    overflow: 'hidden',
  },
  noteBox: {
    gap: spacing.sm,
  },
  noteInput: {
    backgroundColor: colors.bgCard,
    borderColor: colors.bgCardHover,
    borderWidth: 1,
    borderRadius: radii.md,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    color: colors.textPrimary,
    fontSize: fonts.sizeSm,
  },
  noteBody: {
    minHeight: 120,
    maxHeight: 200,
  },
  sheetRow: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
    gap: spacing.sm,
  },
  actionBtn: {
    backgroundColor: colors.bgCardHover,
    borderRadius: radii.md,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
  },
  actionText: {
    color: colors.textPrimary,
    fontWeight: '700',
    fontSize: fonts.sizeSm,
  },
  primaryBtn: {
    backgroundColor: colors.accent,
  },
  primaryBtnText: {
    color: colors.bgBase,
    fontWeight: '700',
    fontSize: fonts.sizeSm,
  },
});
