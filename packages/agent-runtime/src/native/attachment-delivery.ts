import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

import {
  formatNativeAttachmentBytes,
  NATIVE_ATTACHMENT_INLINE_MAX_BYTES,
  type NativeAttachmentMime,
} from '@farmslot/protocol';

import type { NativeAdapterAttachment } from './types.js';

const INLINE_TEXT_DOC_MAX_BYTES = 128 * 1024;

const TEXT_DOCUMENT_MIMES = new Set<NativeAttachmentMime>([
  'text/plain',
  'text/markdown',
  'text/csv',
  'application/json',
  'text/xml',
  'application/xml',
]);

export function defaultAttachmentPrompt(attachments: readonly NativeAdapterAttachment[]): string {
  return attachments.length === 1
    ? 'Please inspect the attached file.'
    : 'Please inspect the attached files.';
}

export function formatAttachmentReferenceLine(attachment: NativeAdapterAttachment): string {
  return `[Attached ${attachment.kind}: ${attachment.filename} (${attachment.mimeType}, ${formatNativeAttachmentBytes(attachment.byteLength)}) — file: ${attachment.storedPath}]`;
}

function readInlineTextDocument(attachment: NativeAdapterAttachment): string | undefined {
  if (
    attachment.kind !== 'document' ||
    !TEXT_DOCUMENT_MIMES.has(attachment.mimeType) ||
    attachment.byteLength > INLINE_TEXT_DOC_MAX_BYTES
  ) {
    return undefined;
  }
  try {
    const buffer = readFileSync(attachment.storedPath);
    if (buffer.includes(0)) return undefined;
    return buffer.toString('utf8');
  } catch (error) {
    // Only fall back to a path reference if the staged file was concurrently removed.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

function readBase64IfInlineable(attachment: NativeAdapterAttachment): string | undefined {
  if (attachment.byteLength > NATIVE_ATTACHMENT_INLINE_MAX_BYTES) return undefined;
  return readFileSync(attachment.storedPath).toString('base64');
}

export interface ClaudeUserMessagePayload {
  content: string | Array<Record<string, unknown>>;
  /** Exact concatenation of text blocks, matching `textContent()` for stream-json replay correlation. */
  correlationText: string;
}

export function buildClaudeUserContent(
  text: string,
  attachments?: readonly NativeAdapterAttachment[],
): ClaudeUserMessagePayload {
  if (!attachments?.length) {
    return { content: text, correlationText: text };
  }
  const blocks: Array<Record<string, unknown>> = [];
  const textParts: string[] = [];

  for (const att of attachments) {
    if (att.kind === 'image') {
      const data = readBase64IfInlineable(att);
      if (data) {
        blocks.push({
          type: 'image',
          source: { type: 'base64', media_type: att.mimeType, data },
        });
        continue;
      }
    } else if (att.mimeType === 'application/pdf') {
      const data = readBase64IfInlineable(att);
      if (data) {
        blocks.push({
          type: 'document',
          source: { type: 'base64', media_type: 'application/pdf', data },
        });
        continue;
      }
    } else if (att.kind === 'document') {
      const inlineText = readInlineTextDocument(att);
      if (inlineText !== undefined) {
        const docText = `${formatAttachmentReferenceLine(att)}\n\`\`\`\n${inlineText}\n\`\`\``;
        blocks.push({ type: 'text', text: docText });
        textParts.push(docText);
        continue;
      }
    }
    const refLine = formatAttachmentReferenceLine(att);
    blocks.push({ type: 'text', text: refLine });
    textParts.push(refLine);
  }

  const effectiveText = text.trim() ? text : defaultAttachmentPrompt(attachments);
  blocks.push({ type: 'text', text: effectiveText });
  textParts.push(effectiveText);

  return {
    content: blocks,
    correlationText: textParts.join(''),
  };
}

export function buildCodexTurnInput(
  text: string,
  attachments?: readonly NativeAdapterAttachment[],
): Array<Record<string, unknown>> {
  if (!attachments?.length) {
    return [{ type: 'text', text }];
  }
  const items: Array<Record<string, unknown>> = [];
  const extraTextParts: string[] = [];

  for (const att of attachments) {
    if (att.kind === 'image') {
      items.push({ type: 'localImage', path: att.storedPath });
      continue;
    }
    const inlineText = readInlineTextDocument(att);
    if (inlineText !== undefined) {
      extraTextParts.push(`${formatAttachmentReferenceLine(att)}\n\`\`\`\n${inlineText}\n\`\`\``);
    } else {
      extraTextParts.push(formatAttachmentReferenceLine(att));
    }
  }

  const effectiveText = text.trim() ? text : defaultAttachmentPrompt(attachments);
  const fullText = extraTextParts.length
    ? `${extraTextParts.join('\n\n')}\n\n${effectiveText}`
    : effectiveText;
  items.push({ type: 'text', text: fullText });
  return items;
}

export interface PiPromptPayload {
  message: string;
  images?: Array<{ type: 'image'; data: string; mimeType: string }>;
}

export function buildPiPromptPayload(
  text: string,
  attachments?: readonly NativeAdapterAttachment[],
): PiPromptPayload {
  if (!attachments?.length) {
    return { message: text };
  }
  const images: Array<{ type: 'image'; data: string; mimeType: string }> = [];
  const refParts: string[] = [];

  for (const att of attachments) {
    if (att.kind === 'image') {
      const data = readBase64IfInlineable(att);
      if (data) {
        images.push({ type: 'image', data, mimeType: att.mimeType });
        continue;
      }
    }
    const inlineText = readInlineTextDocument(att);
    if (inlineText !== undefined) {
      refParts.push(`${formatAttachmentReferenceLine(att)}\n\`\`\`\n${inlineText}\n\`\`\``);
    } else {
      refParts.push(formatAttachmentReferenceLine(att));
    }
  }

  const effectiveText = text.trim() ? text : defaultAttachmentPrompt(attachments);
  const message = refParts.length ? `${refParts.join('\n\n')}\n\n${effectiveText}` : effectiveText;
  return {
    message,
    ...(images.length ? { images } : {}),
  };
}

export interface AcpPromptCapabilities {
  image?: boolean;
  audio?: boolean;
  embeddedContext?: boolean;
}

export function buildAcpPromptBlocks(
  text: string,
  attachments?: readonly NativeAdapterAttachment[],
  promptCapabilities?: AcpPromptCapabilities,
): Array<Record<string, unknown>> {
  if (!attachments?.length) {
    return [{ type: 'text', text }];
  }
  const blocks: Array<Record<string, unknown>> = [];
  const fallbackRefs: string[] = [];

  for (const att of attachments) {
    if (att.kind === 'image' && promptCapabilities?.image === true) {
      const data = readBase64IfInlineable(att);
      if (data) {
        blocks.push({ type: 'image', mimeType: att.mimeType, data });
        continue;
      }
    } else if (att.kind === 'audio' && promptCapabilities?.audio === true) {
      const data = readBase64IfInlineable(att);
      if (data) {
        blocks.push({ type: 'audio', mimeType: att.mimeType, data });
        continue;
      }
    } else if (att.kind === 'document' && promptCapabilities?.embeddedContext === true) {
      const inlineText = readInlineTextDocument(att);
      if (inlineText !== undefined) {
        blocks.push({
          type: 'resource',
          resource: {
            uri: pathToFileURL(att.storedPath).href,
            mimeType: att.mimeType,
            text: inlineText,
          },
        });
        continue;
      }
    }
    fallbackRefs.push(formatAttachmentReferenceLine(att));
  }

  const effectiveText = text.trim() ? text : defaultAttachmentPrompt(attachments);
  const finalText = fallbackRefs.length
    ? `${fallbackRefs.join('\n')}\n\n${effectiveText}`
    : effectiveText;
  blocks.push({ type: 'text', text: finalText });
  return blocks;
}
