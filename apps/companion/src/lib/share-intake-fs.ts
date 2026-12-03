type LegacyFileSystemModule = typeof import('expo-file-system/legacy');

let cachedFileSystemPromise: Promise<LegacyFileSystemModule | null> | null = null;

function loadLegacyFileSystem(): Promise<LegacyFileSystemModule | null> {
  if (!cachedFileSystemPromise) {
    cachedFileSystemPromise = import('expo-file-system/legacy').catch(() => null);
  }
  return cachedFileSystemPromise;
}

export async function deleteLocalTempFile(uri: string): Promise<void> {
  try {
    const fs = await loadLegacyFileSystem();
    if (!fs) return;
    await fs.deleteAsync(uri, { idempotent: true });
  } catch {
    // Best-effort cache file cleanup.
  }
}

export async function getLocalFileSize(uri: string): Promise<number | null> {
  try {
    const fs = await loadLegacyFileSystem();
    if (!fs) return null;
    const info = await fs.getInfoAsync(uri);
    return info.exists && 'size' in info && typeof info.size === 'number' ? info.size : null;
  } catch {
    return null;
  }
}

export async function readLocalFileBase64(uri: string): Promise<string> {
  const fs = await loadLegacyFileSystem();
  if (!fs) {
    throw new Error('Local file system module is unavailable.');
  }
  return fs.readAsStringAsync(uri, { encoding: fs.EncodingType.Base64 });
}
