import { Methods } from '@farmslot/protocol';

import { gateway } from '../../../gateway-client.js';
import { currentUiPreferenceScope } from '../../../utils/ui-density.js';
import { readTerminalClipboardAllowed } from '../../../utils/ui-preferences-storage.js';
import {
  dropCarriesFiles,
  type ImageCandidate,
  imageCandidatesFromClipboard,
  imageCandidatesFromDrop,
  TerminalAttachmentQueue,
  unsupportedDropFilenames,
} from '../terminal-attachment-model.js';
import { extractOsc52Clipboard } from '../terminal-view-model.js';
import {
  deliverSanitizedCommandPaste,
  sanitizeClipboardPasteText,
} from '../terminal-view-queries.js';

import type { TerminalViewHost } from './types.js';

const OSC52_BLOCKED_MESSAGE =
  'Clipboard write blocked. Allow it in Settings → Interface & Toolbar.';

async function readBlobBase64(blob: Blob): Promise<string> {
  const buffer = new Uint8Array(await blob.arrayBuffer());
  let binary = '';
  for (const byte of buffer) binary += String.fromCharCode(byte);
  return btoa(binary);
}

/** Clipboard images for the Cmd+V path, where no native paste event is delivered. */
async function readClipboardImages(): Promise<ImageCandidate[]> {
  if (!navigator.clipboard.read) return [];
  const candidates: ImageCandidate[] = [];
  for (const item of await navigator.clipboard.read()) {
    const mimeType = item.types.find((type) => type.startsWith('image/'));
    if (!mimeType) continue;
    const blob = await item.getType(mimeType);
    const filename = `pasted-image.${mimeType.split('/')[1]}`;
    candidates.push({
      file: new File([blob], filename, { type: mimeType }),
      filename,
      mimeType,
    });
  }
  return candidates;
}

/**
 * Attachments are slot-scoped: the upload/delivery protocol resolves a slot plus an agent
 * context, and a `tmux.worker` terminal has neither. Offering the affordance there would
 * advertise a feature whose every request must fail, so the whole surface is disabled.
 */
export function attachmentsSupported(host: TerminalViewHost): boolean {
  return !host.nativeWorker && !host._retiredTarget && !host._workerRef() && Boolean(host.slotId);
}

export function initAttachmentQueue(host: TerminalViewHost): void {
  if (host._attachmentQueue) return;
  host._attachmentQueue = new TerminalAttachmentQueue(
    {
      uploadChunk: ({ target, ...params }) =>
        gateway.request(Methods.TERMINAL_ATTACHMENT_UPLOAD, { ...target, ...params }),
      deliver: ({ target, ...params }) =>
        gateway.request(Methods.TERMINAL_ATTACHMENT_DELIVER, { ...target, ...params }),
      readChunkBase64: (file, start, end) => readBlobBase64(file.slice(start, end)),
      newId: () => crypto.randomUUID(),
      revokePreview: (url) => URL.revokeObjectURL(url),
    },
    () => {
      host._attachments = host._attachmentQueue?.list() ?? [];
    },
  );
}

export async function enqueueAttachments(
  host: TerminalViewHost,
  candidates: ImageCandidate[],
): Promise<void> {
  initAttachmentQueue(host);
  // Snapshot the terminal identity once. Every chunk and the delivery replay this exact
  // target, so switching run/role/context mid-upload cannot retarget an in-flight image.
  const target = host._targetParams();
  for (const candidate of candidates) {
    host._log('attachment', `${candidate.filename} ${candidate.file.size}B`);
    await host._attachmentQueue!.add(candidate, URL.createObjectURL(candidate.file), target);
  }
}

/**
 * Clipboard paste. Images become attachments; plain text with unsafe control characters is
 * sanitized before reaching xterm's paste path so clipboard payloads cannot execute Ctrl+C /
 * Ctrl+U / ESC sequences in the remote pane.
 */
export function handleTerminalPaste(host: TerminalViewHost, event: ClipboardEvent): void {
  if (attachmentsSupported(host)) {
    const candidates = imageCandidatesFromClipboard(event.clipboardData);
    if (candidates.length > 0) {
      event.preventDefault();
      event.stopPropagation();
      void enqueueAttachments(host, candidates);
      return;
    }
  }
  if (host._mode !== 'pty' || !host._terminal) return;
  if (!host._termContainer?.contains(event.target as Node | null)) return;
  const raw = event.clipboardData?.getData('text/plain');
  if (!raw) return;
  const sanitized = sanitizeClipboardPasteText(raw);
  if (sanitized === raw) return;
  event.preventDefault();
  event.stopPropagation();
  if (sanitized) host._terminal.paste(sanitized);
}

/**
 * Image reads need the `clipboard-read` permission, which text reads do not. A denied or
 * unsupported read is an expected, recoverable state: report it and let the text path run,
 * rather than turning Cmd+V into a no-op.
 */
async function readClipboardImagesOrWarn(host: TerminalViewHost): Promise<ImageCandidate[]> {
  try {
    return await readClipboardImages();
  } catch (err) {
    host._warn('clipboard image read (falling back to text paste)', err);
    return [];
  }
}

/**
 * Cmd+V path: the keydown handler consumes the event, so read the clipboard directly.
 * Re-checks `isStillCurrent()` after each async clipboard read so switching workers or slots
 * while clipboard access is pending never pastes into the replacement terminal.
 */
export async function handleCommandPaste(
  host: TerminalViewHost,
  send: (data: string) => void,
  isStillCurrent: () => boolean,
): Promise<void> {
  const images = attachmentsSupported(host) ? await readClipboardImagesOrWarn(host) : [];
  if (!isStillCurrent()) return;
  if (images.length > 0) {
    await enqueueAttachments(host, images);
    return;
  }
  await deliverSanitizedCommandPaste({
    readText: () => navigator.clipboard.readText(),
    isStillCurrent,
    pasteToTerminal: host._terminal ? (text) => host._terminal?.paste(text) : undefined,
    sendRaw: send,
  });
}

export function handleDragOver(host: TerminalViewHost, event: DragEvent): void {
  if (!attachmentsSupported(host) || !dropCarriesFiles(event.dataTransfer)) return;
  event.preventDefault();
  if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
}

export function handleDragEnter(host: TerminalViewHost, event: DragEvent): void {
  if (!attachmentsSupported(host) || !dropCarriesFiles(event.dataTransfer)) return;
  event.preventDefault();
  host._dragDepth++;
  host._dragActive = true;
}

export function handleDragLeave(host: TerminalViewHost): void {
  host._dragDepth = Math.max(0, host._dragDepth - 1);
  if (host._dragDepth === 0) host._dragActive = false;
}

export function handleDrop(host: TerminalViewHost, event: DragEvent): void {
  host._dragDepth = 0;
  host._dragActive = false;
  if (!attachmentsSupported(host) || !dropCarriesFiles(event.dataTransfer)) return;
  // Any file payload must be consumed here. Returning early on an unsupported type lets the
  // browser's default handler open the file and navigate away from Command Center — after we
  // already showed a drop target inviting the drop.
  event.preventDefault();
  const candidates = imageCandidatesFromDrop(event.dataTransfer);
  if (candidates.length === 0) {
    initAttachmentQueue(host);
    host._attachmentQueue!.rejectUnsupported(unsupportedDropFilenames(event.dataTransfer));
    return;
  }
  void enqueueAttachments(host, candidates);
}

// Take OSC 52 clipboard sequences out of the output. Any program in the pane can send one, so
// they reach the browser clipboard only when the operator allowed that in Settings.
// Format: \x1b]52;<selections>;<base64>\x07  or  \x1b]52;<selections>;<base64>\x1b\\
export function interceptOsc52(host: TerminalViewHost, data: string): string {
  const result = extractOsc52Clipboard(data, atob);
  const allowed =
    result.clipboardTexts.length > 0 && readTerminalClipboardAllowed(currentUiPreferenceScope());
  for (const text of result.clipboardTexts) {
    host._log('osc52', `${text.length} chars ${allowed ? 'copied' : 'blocked'}`);
    if (allowed) copyToClipboard(host, text);
    else showCopyToast(host, OSC52_BLOCKED_MESSAGE, 4000);
  }
  for (const err of result.decodeErrors) {
    host._warn('osc52 clipboard decode', err);
  }
  return result.data;
}

function showCopyToast(host: TerminalViewHost, message: string, durationMs: number): void {
  host._copyToast = message;
  clearTimeout(host._copyToastTimer);
  host._copyToastTimer = setTimeout(() => {
    host._copyToast = '';
  }, durationMs);
}

export function copyToClipboard(host: TerminalViewHost, text: string): void {
  const showToast = () => showCopyToast(host, 'Copied', 1500);
  // navigator.clipboard requires document focus — use textarea fallback if it fails
  navigator.clipboard.writeText(text).then(
    () => {
      host._log('auto-copy', `${text.length} chars`);
      showToast();
    },
    () => {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      document.body.removeChild(ta);
      host._log('auto-copy-fallback', `${text.length} chars`);
      showToast();
    },
  );
}
