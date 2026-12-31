import { DICTATION_TEMP_FILE_EXTENSIONS, isMissingFileError } from './local-voice-dictation';
import type {
  DictationRecordingResult,
  LocalVoiceDictationSessionDeps,
} from './local-voice-dictation-session';

type FileDeps = Pick<
  LocalVoiceDictationSessionDeps,
  'deleteFile' | 'getTempDirectory' | 'listDirectory' | 'warn'
>;

export function joinDirUri(dirUri: string, filename: string): string {
  return dirUri.endsWith('/') ? `${dirUri}${filename}` : `${dirUri}/${filename}`;
}

export async function deleteTempFile(deps: FileDeps, fileUri: string): Promise<void> {
  try {
    await deps.deleteFile(fileUri);
  } catch (cause) {
    // ENOENT means the temp file was already removed before cleanup ran.
    if (isMissingFileError(cause)) return;
    deps.warn('[voice-dictation] Failed to delete temp audio file:', fileUri, cause);
  }
}

export async function deleteRecordingFiles(
  deps: FileDeps,
  result: DictationRecordingResult | null | undefined,
): Promise<void> {
  const uris = new Set<string>();
  if (result?.fileUri) uris.add(result.fileUri);
  if (result?.compression?.compressedFileUri) uris.add(result.compression.compressedFileUri);
  for (const uri of uris) {
    await deleteTempFile(deps, uri);
  }
}

/** What the recorder wrote, read from disk when the OS ended the recording before we did. */
export async function findRecordingFile(
  deps: FileDeps,
  baseFilename: string | null,
): Promise<DictationRecordingResult | null> {
  const directory = deps.getTempDirectory();
  if (!baseFilename || !directory) return null;
  const entry = (await deps.listDirectory(directory)).find((name) =>
    DICTATION_TEMP_FILE_EXTENSIONS.some((ext) => name === `${baseFilename}${ext}`),
  );
  return entry ? { fileUri: joinDirUri(directory, entry) } : null;
}
