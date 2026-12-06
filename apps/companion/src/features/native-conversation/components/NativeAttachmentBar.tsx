import { type RecordingConfig, useAudioRecorder } from '@siteed/audio-studio';
import { CameraView, useCameraPermissions } from 'expo-camera';
import * as Clipboard from 'expo-clipboard';
import * as FileSystem from 'expo-file-system/legacy';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Image,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';

import {
  formatNativeAttachmentBytes,
  NATIVE_ATTACHMENT_MAX_COUNT,
  type NativeMultimodalCapabilities,
  nativeMultimodalSummary,
} from '@farmslot/protocol';

import { ensureMicrophonePermission } from '../../../lib/audio-permissions';
import {
  companionAttachmentKindBadge,
  type CompanionDraftAttachment,
  readAndDeleteRecordedAudio,
  readPickedAttachmentAsset,
  remainingAttachmentSlots,
  stopAndDeleteRecording,
  stripDataUriPrefix,
  supportedMimeTypesForCapabilities,
  utf8ToBase64,
} from '../../../lib/native-attachments';
import {
  isDocumentPickerNativeAvailable,
  isImagePickerNativeAvailable,
  launchImageLibrarySafe,
  pickDocumentsSafe,
} from '../../../lib/native-pickers';
import { colors, fonts, radii, spacing } from '../../../lib/theme';
import { resolveAttachmentImageUri } from '../../../lib/universal-visual-feedback';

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
  onAnnotate,
}: {
  attachments: readonly CompanionDraftAttachment[];
  onRemove: (attachmentId: string) => void;
  onRetry: (attachmentId: string) => void;
  onAnnotate?: (attachment: CompanionDraftAttachment) => void;
}) {
  if (!attachments.length) return null;
  return (
    <ScrollView
      horizontal
      showsHorizontalScrollIndicator={false}
      testID="companion-native-attachment-strip"
      contentContainerStyle={styles.strip}
    >
      {attachments.map((att) => {
        const imageUri = resolveAttachmentImageUri(att);
        const canAnnotate = Boolean(onAnnotate && imageUri);
        return (
          <View
            key={att.attachmentId}
            testID={`companion-native-attachment-chip-${att.attachmentId}`}
            style={[styles.chip, att.status === 'error' && styles.chipError]}
          >
            {imageUri ? (
              canAnnotate ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={`Annotate ${att.filename}`}
                  onPress={() => onAnnotate?.(att)}
                >
                  <Image source={{ uri: imageUri }} style={styles.thumb} />
                </Pressable>
              ) : (
                <Image source={{ uri: imageUri }} style={styles.thumb} />
              )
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
            {canAnnotate ? (
              <Pressable
                testID={`companion-native-attachment-annotate-${att.attachmentId}`}
                accessibilityRole="button"
                accessibilityLabel={`Annotate ${att.filename}`}
                style={styles.annotatePill}
                onPress={() => onAnnotate?.(att)}
              >
                <Text style={styles.annotateText}>Annotate</Text>
              </Pressable>
            ) : null}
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
        );
      })}
    </ScrollView>
  );
}

export function NativeAttachmentPickerModal({
  visible,
  capabilities,
  existingCount = 0,
  onCaptureLiveScreen,
  onClose,
  onAttach,
}: {
  visible: boolean;
  capabilities: NativeMultimodalCapabilities;
  existingCount?: number;
  onCaptureLiveScreen?: () => void;
  onClose: () => void;
  onAttach: (payload: NativeAttachmentPayloadInput) => void;
}) {
  const [cameraOpen, setCameraOpen] = useState(false);
  const [noteOpen, setNoteOpen] = useState(false);
  const [noteFilename, setNoteFilename] = useState('note.md');
  const [noteBody, setNoteBody] = useState('');
  const [recording, setRecording] = useState(false);
  const [picking, setPicking] = useState(false);
  const [statusError, setStatusError] = useState('');
  const [cameraPermission, requestCameraPermission] = useCameraPermissions();
  const cameraRef = useRef<CameraView>(null);
  const audioRecorder = useAudioRecorder();
  const recordingRef = useRef(false);
  const pickingRef = useRef(false);
  const pendingLiveCaptureRef = useRef(false);
  const pickerSessionRef = useRef(0);
  const audioRecorderRef = useRef(audioRecorder);
  audioRecorderRef.current = audioRecorder;

  const remainingSlots = remainingAttachmentSlots(existingCount);
  const canImage = capabilities.supported && capabilities.kinds.includes('image');
  const canAudio = capabilities.supported && capabilities.kinds.includes('audio');
  const canDocument = capabilities.supported && capabilities.kinds.includes('document');
  const canPickFile = canDocument || canImage || canAudio;
  const imagePickerAvailable = isImagePickerNativeAvailable();
  const documentPickerAvailable = isDocumentPickerNativeAvailable();

  const deleteTempFile = useCallback(async (fileUri: string) => {
    try {
      await FileSystem.deleteAsync(fileUri, { idempotent: true });
    } catch {
      // Best-effort temp file cleanup on device cache.
    }
  }, []);

  const getFileSize = useCallback(async (fileUri: string): Promise<number | null> => {
    try {
      const info = await FileSystem.getInfoAsync(fileUri);
      return info.exists && 'size' in info && typeof info.size === 'number' ? info.size : null;
    } catch {
      return null;
    }
  }, []);

  const readBase64 = useCallback(
    (fileUri: string) =>
      FileSystem.readAsStringAsync(fileUri, {
        encoding: FileSystem.EncodingType.Base64,
      }),
    [],
  );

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
    if (!visible) {
      pickerSessionRef.current += 1;
      if (recordingRef.current) {
        void discardActiveRecording();
      }
    }
  }, [visible, discardActiveRecording]);

  useEffect(
    () => () => {
      pickerSessionRef.current += 1;
      void discardActiveRecording();
    },
    [discardActiveRecording],
  );

  const closeAll = () => {
    pickerSessionRef.current += 1;
    void discardActiveRecording();
    setCameraOpen(false);
    setNoteOpen(false);
    setStatusError('');
    onClose();
  };

  const handleChoosePhotoLibrary = async () => {
    if (pickingRef.current) return;
    setStatusError('');
    if (remainingSlots <= 0) {
      setStatusError(`At most ${NATIVE_ATTACHMENT_MAX_COUNT} attachments are allowed per message.`);
      return;
    }
    const myPickerSession = pickerSessionRef.current;
    pickingRef.current = true;
    setPicking(true);
    try {
      const result = await launchImageLibrarySafe({
        mediaTypes: ['images'],
        allowsMultipleSelection: true,
        selectionLimit: remainingSlots,
        quality: 0.9,
        base64: false,
      });
      if (pickerSessionRef.current !== myPickerSession) return;
      if (result.canceled || !result.assets?.length) {
        return;
      }
      const errors: string[] = [];
      let attached = 0;
      const toProcess = result.assets.slice(0, remainingSlots);
      if (result.assets.length > remainingSlots) {
        errors.push(
          `Only ${remainingSlots} attachment slot(s) remaining; extra photos were skipped.`,
        );
      }
      for (const asset of toProcess) {
        if (pickerSessionRef.current !== myPickerSession) return;
        try {
          const outcome = await readPickedAttachmentAsset({
            uri: asset.uri,
            fileName: asset.fileName,
            mimeType: asset.mimeType,
            // Always stat the exported URI rather than trusting source fileSize (Android can
            // report the original photo size even when quality: 0.9 wrote a smaller copy).
            byteLength: undefined,
            fallbackPrefix: 'photo',
            capabilities,
            deleteNonImageTempFile: false,
            getFileSize,
            readAsBase64: readBase64,
            deleteFile: deleteTempFile,
          });
          if (pickerSessionRef.current !== myPickerSession) return;
          if (outcome.payload) {
            onAttach(outcome.payload);
            attached += 1;
          } else if (outcome.error) {
            errors.push(outcome.error);
          }
        } catch (cause) {
          errors.push(cause instanceof Error ? cause.message : String(cause));
        }
      }
      if (pickerSessionRef.current !== myPickerSession) return;
      if (errors.length > 0) {
        setStatusError(errors[0]!);
        return;
      }
      if (attached > 0) {
        closeAll();
      }
    } catch (cause) {
      if (pickerSessionRef.current === myPickerSession) {
        setStatusError(cause instanceof Error ? cause.message : String(cause));
      }
    } finally {
      pickingRef.current = false;
      setPicking(false);
    }
  };

  const handleChooseDeviceFile = async () => {
    if (pickingRef.current) return;
    setStatusError('');
    if (remainingSlots <= 0) {
      setStatusError(`At most ${NATIVE_ATTACHMENT_MAX_COUNT} attachments are allowed per message.`);
      return;
    }
    const allowedMimeTypes = supportedMimeTypesForCapabilities(capabilities);
    if (!allowedMimeTypes.length) {
      setStatusError(capabilities.reason ?? 'Attachments unavailable for this model.');
      return;
    }
    const myPickerSession = pickerSessionRef.current;
    pickingRef.current = true;
    setPicking(true);
    try {
      const result = await pickDocumentsSafe({
        type: allowedMimeTypes,
        multiple: true,
        copyToCacheDirectory: true,
      });
      if (result.canceled || !result.assets?.length) {
        return;
      }
      if (pickerSessionRef.current !== myPickerSession) {
        for (const asset of result.assets) {
          await deleteTempFile(asset.uri);
        }
        return;
      }
      const errors: string[] = [];
      let attached = 0;
      const toProcess = result.assets.slice(0, remainingSlots);
      const overflow = result.assets.slice(remainingSlots);
      if (overflow.length > 0) {
        errors.push(
          `Only ${remainingSlots} attachment slot(s) remaining; extra files were skipped.`,
        );
        for (const extra of overflow) {
          await deleteTempFile(extra.uri);
        }
      }
      for (let i = 0; i < toProcess.length; i += 1) {
        const asset = toProcess[i]!;
        if (pickerSessionRef.current !== myPickerSession) {
          for (let j = i; j < toProcess.length; j += 1) {
            await deleteTempFile(toProcess[j]!.uri);
          }
          return;
        }
        try {
          const outcome = await readPickedAttachmentAsset({
            uri: asset.uri,
            fileName: asset.name,
            mimeType: asset.mimeType,
            byteLength: asset.size,
            fallbackPrefix: 'file',
            capabilities,
            deleteNonImageTempFile: true,
            getFileSize,
            readAsBase64: readBase64,
            deleteFile: deleteTempFile,
          });
          if (pickerSessionRef.current !== myPickerSession) {
            if (outcome.payload?.previewUri) {
              await deleteTempFile(outcome.payload.previewUri);
            }
            for (let j = i + 1; j < toProcess.length; j += 1) {
              await deleteTempFile(toProcess[j]!.uri);
            }
            return;
          }
          if (outcome.payload) {
            onAttach(outcome.payload);
            attached += 1;
          } else if (outcome.error) {
            errors.push(outcome.error);
          }
        } catch (cause) {
          errors.push(cause instanceof Error ? cause.message : String(cause));
        }
      }
      if (pickerSessionRef.current !== myPickerSession) return;
      if (errors.length > 0) {
        setStatusError(errors[0]!);
        return;
      }
      if (attached > 0) {
        closeAll();
      }
    } catch (cause) {
      if (pickerSessionRef.current === myPickerSession) {
        setStatusError(cause instanceof Error ? cause.message : String(cause));
      }
    } finally {
      pickingRef.current = false;
      setPicking(false);
    }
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

  const handleModalDismiss = useCallback(() => {
    if (!pendingLiveCaptureRef.current) return;
    pendingLiveCaptureRef.current = false;
    onCaptureLiveScreen?.();
  }, [onCaptureLiveScreen]);

  // Keep <Modal> mounted for iOS onDismiss while skipping inner subtree reconciliation when closed.
  return (
    <Modal
      transparent
      visible={visible}
      animationType="fade"
      onRequestClose={closeAll}
      onDismiss={handleModalDismiss}
    >
      {visible ? (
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
              <ScrollView
                bounces={false}
                showsVerticalScrollIndicator={false}
                contentContainerStyle={styles.options}
              >
                {onCaptureLiveScreen ? (
                  <Pressable
                    testID="companion-native-attach-live-screen"
                    accessibilityRole="button"
                    disabled={picking}
                    style={[styles.optionBtn, styles.featuredOptionBtn, picking && styles.disabled]}
                    onPress={() => {
                      if (Platform.OS === 'ios') {
                        pendingLiveCaptureRef.current = true;
                        closeAll();
                        return;
                      }
                      closeAll();
                      onCaptureLiveScreen();
                    }}
                  >
                    <Text style={styles.optionTitle}>Capture live app screen</Text>
                    <Text style={styles.optionHint}>
                      Grab the live Simulator, Android, or Extension frame and annotate directly
                    </Text>
                  </Pressable>
                ) : null}
                <Pressable
                  testID="companion-native-attach-photo-library"
                  accessibilityRole="button"
                  disabled={!canImage || !imagePickerAvailable || picking || remainingSlots <= 0}
                  style={[
                    styles.optionBtn,
                    !onCaptureLiveScreen && styles.featuredOptionBtn,
                    (!canImage || !imagePickerAvailable || picking || remainingSlots <= 0) &&
                      styles.disabled,
                  ]}
                  onPress={() => void handleChoosePhotoLibrary()}
                >
                  <Text style={styles.optionTitle}>Choose photo or screenshot</Text>
                  <Text style={styles.optionHint}>
                    {!canImage
                      ? 'Images unavailable for this model'
                      : !imagePickerAvailable
                        ? 'Requires an updated Farmslot Companion app build'
                        : 'Pick one or more photos or screenshots from your library'}
                  </Text>
                </Pressable>
                <Pressable
                  testID="companion-native-attach-document"
                  accessibilityRole="button"
                  disabled={
                    !canPickFile || !documentPickerAvailable || picking || remainingSlots <= 0
                  }
                  style={[
                    styles.optionBtn,
                    (!canPickFile || !documentPickerAvailable || picking || remainingSlots <= 0) &&
                      styles.disabled,
                  ]}
                  onPress={() => void handleChooseDeviceFile()}
                >
                  <Text style={styles.optionTitle}>Choose file from device</Text>
                  <Text style={styles.optionHint}>
                    {!canPickFile
                      ? 'Attachments unavailable for this model'
                      : !documentPickerAvailable
                        ? 'Requires an updated Farmslot Companion app build'
                        : 'Attach PDFs, logs, JSON, markdown, images, or audio files'}
                  </Text>
                </Pressable>
                <Pressable
                  testID="companion-native-attach-paste-image"
                  accessibilityRole="button"
                  disabled={!canImage || picking}
                  style={[styles.optionBtn, (!canImage || picking) && styles.disabled]}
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
                  testID="companion-native-attach-audio"
                  accessibilityRole="button"
                  disabled={!canAudio || picking}
                  style={[styles.optionBtn, (!canAudio || picking) && styles.disabled]}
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
                  disabled={!canDocument || picking}
                  style={[styles.optionBtn, (!canDocument || picking) && styles.disabled]}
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
                  disabled={!canDocument || picking}
                  style={[styles.optionBtn, (!canDocument || picking) && styles.disabled]}
                  onPress={() => setNoteOpen(true)}
                >
                  <Text style={styles.optionTitle}>Attach markdown / JSON note</Text>
                  <Text style={styles.optionHint}>
                    {canDocument
                      ? 'Compose or paste a named .md / .txt / .json file'
                      : 'Documents unavailable for this model'}
                  </Text>
                </Pressable>
                <Pressable
                  testID="companion-native-attach-camera"
                  accessibilityRole="button"
                  disabled={!canImage || picking}
                  style={[styles.optionBtn, (!canImage || picking) && styles.disabled]}
                  onPress={() => void handleOpenCamera()}
                >
                  <Text style={styles.optionTitle}>Phone camera photo</Text>
                  <Text style={styles.optionHint}>
                    {canImage
                      ? 'Capture with your phone camera (JPEG)'
                      : 'Images unavailable for this model'}
                  </Text>
                </Pressable>
              </ScrollView>
            )}
          </View>
        </View>
      ) : null}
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
    maxWidth: 268,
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
  annotatePill: {
    paddingHorizontal: spacing.sm,
    paddingVertical: 3,
    borderRadius: 999,
    borderWidth: 1,
    borderColor: colors.accent + '66',
    backgroundColor: colors.accent + '18',
  },
  annotateText: {
    color: colors.accent,
    fontSize: 10,
    fontWeight: '700',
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
    maxHeight: '85%',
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
  featuredOptionBtn: {
    borderColor: colors.accent,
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
  disabled: { opacity: 0.45 },
  cameraBox: { gap: spacing.sm },
  cameraPreview: { height: 260, borderRadius: radii.md, overflow: 'hidden' },
  noteBox: { gap: spacing.sm },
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
