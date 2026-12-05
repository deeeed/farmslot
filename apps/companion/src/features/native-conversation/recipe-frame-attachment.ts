import * as FileSystem from 'expo-file-system/legacy';

import { type ArtifactHttpHeaders, artifactSource } from '../../lib/artifact-url';

import type { NativeAttachmentPayloadInput } from './components/NativeAttachmentBar';
import type { RecentRecipeFrame } from './live-capture-sources-model';

const MANAGED_PREVIEW_SUBDIR = 'farmslot-shared';

function inferImageMimeType(path: string): string {
  const lower = path.toLowerCase();
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  if (lower.endsWith('.webp')) return 'image/webp';
  return 'image/png';
}

function sanitizeFilename(name: string, mimeType: string): string {
  const cleaned = name
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  if (cleaned && /\.(png|jpe?g|webp)$/i.test(cleaned)) return cleaned;
  const ext = mimeType === 'image/jpeg' ? 'jpg' : mimeType === 'image/webp' ? 'webp' : 'png';
  return `${cleaned || 'recipe-frame'}.${ext}`;
}

async function cleanupDownloadedFrame(uri: string): Promise<void> {
  try {
    await FileSystem.deleteAsync(uri, { idempotent: true });
  } catch (cleanupError) {
    // Best-effort temp cache cleanup; log visibly without masking the primary failure.
    console.warn('[recipe-frame-attachment] failed to remove temp cache file', uri, cleanupError);
  }
}

export type RecipeFrameAttachmentOutcome =
  | { ok: true; payload: NativeAttachmentPayloadInput }
  | { ok: false; reason: string };

/**
 * Loads a recipe frame image (either held locally or fetched with gateway auth headers
 * into `<cache>/farmslot-shared/`) so it can be attached directly to the native composer.
 */
export async function loadRecipeFrameAttachment(
  frame: RecentRecipeFrame,
  authHeaders?: ArtifactHttpHeaders,
): Promise<RecipeFrameAttachmentOutcome> {
  const source = artifactSource(frame.uri, authHeaders);
  const mimeType = inferImageMimeType(frame.artifactPath || frame.label);
  const filename = sanitizeFilename(
    frame.artifactPath.split('/').pop() || frame.label || 'recipe-frame',
    mimeType,
  );

  let downloadedUri: string | undefined;
  try {
    let readableUri = source.uri;
    if (/^https?:\/\//i.test(source.uri)) {
      const cacheDir = FileSystem.cacheDirectory;
      if (!cacheDir) {
        return { ok: false, reason: 'Device cache directory is unavailable.' };
      }
      const dir = `${cacheDir}${MANAGED_PREVIEW_SUBDIR}/`;
      await FileSystem.makeDirectoryAsync(dir, { intermediates: true });
      const suffix = Math.random().toString(36).slice(2, 8);
      const dest = `${dir}frame-${suffix}-${filename}`;
      const result = await FileSystem.downloadAsync(
        source.uri,
        dest,
        source.headers ? { headers: source.headers } : undefined,
      );
      if (result.status < 200 || result.status >= 300) {
        await cleanupDownloadedFrame(dest);
        return {
          ok: false,
          reason: `Could not fetch recipe frame (HTTP ${result.status}).`,
        };
      }
      downloadedUri = result.uri;
      readableUri = result.uri;
    }

    const base64 = await FileSystem.readAsStringAsync(readableUri, {
      encoding: FileSystem.EncodingType.Base64,
    });
    if (!base64.trim()) {
      if (downloadedUri) {
        await cleanupDownloadedFrame(downloadedUri);
      }
      return { ok: false, reason: 'Recipe frame image was empty.' };
    }

    return {
      ok: true,
      payload: {
        filename,
        mimeType,
        base64,
        previewUri: readableUri,
      },
    };
  } catch (cause) {
    if (downloadedUri) {
      await cleanupDownloadedFrame(downloadedUri);
    }
    return {
      ok: false,
      reason: cause instanceof Error ? cause.message : String(cause),
    };
  }
}
