import type * as DocumentPickerType from 'expo-document-picker';
import type * as ImagePickerType from 'expo-image-picker';
import { requireOptionalNativeModule } from 'expo-modules-core';
import { Platform } from 'react-native';

export function isImagePickerNativeAvailable(): boolean {
  if (Platform.OS === 'web') return true;
  try {
    return requireOptionalNativeModule('ExponentImagePicker') !== null;
  } catch {
    return false;
  }
}

export function isDocumentPickerNativeAvailable(): boolean {
  if (Platform.OS === 'web') return true;
  try {
    return requireOptionalNativeModule('ExpoDocumentPicker') !== null;
  } catch {
    return false;
  }
}

export async function launchImageLibrarySafe(
  options: ImagePickerType.ImagePickerOptions,
): Promise<ImagePickerType.ImagePickerResult> {
  if (!isImagePickerNativeAvailable()) {
    throw new Error('Update Farmslot Companion to choose photos from your library.');
  }
  const ImagePicker = await import('expo-image-picker');
  return ImagePicker.launchImageLibraryAsync({
    ...options,
    ...(Platform.OS === 'ios'
      ? {
          preferredAssetRepresentationMode:
            ImagePicker.UIImagePickerPreferredAssetRepresentationMode.Compatible,
        }
      : {}),
  });
}

export async function pickDocumentsSafe(
  options: DocumentPickerType.DocumentPickerOptions,
): Promise<DocumentPickerType.DocumentPickerResult> {
  if (!isDocumentPickerNativeAvailable()) {
    throw new Error('Update Farmslot Companion to choose files from your device.');
  }
  const DocumentPicker = await import('expo-document-picker');
  return DocumentPicker.getDocumentAsync(options);
}
