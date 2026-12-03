import { randomUUID } from 'node:crypto';
import { constants as fsConstants, type Stats } from 'node:fs';
import { chmod, lstat, open, rename, unlink, writeFile } from 'node:fs/promises';

import {
  type CopilotMemoryAppendParams,
  type CopilotMemoryAppendResult,
  type CopilotMemoryGetResult,
  type CopilotMemorySetParams,
  type CopilotMemorySetResult,
  MAX_COPILOT_MEMORY_BYTES,
} from '@farmslot/protocol';

import { redactCommandCredentials } from '../core/credential-redaction.js';

import { type CopilotRuntimeStore, redactCopilotValue } from './session-store.js';

interface PersistedCopilotMemoryConfig {
  schemaVersion: 1;
  enabled: boolean;
}

interface SecretPatternRule {
  label: string;
  pattern: RegExp;
}

const COPILOT_MEMORY_SECRET_RULES: readonly SecretPatternRule[] = [
  { label: 'private key PEM block', pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/ },
  {
    label: 'API secret key (sk-)',
    pattern: /(?<![A-Za-z0-9_-])sk-[A-Za-z0-9_-]{8,}/,
  },
  {
    label: 'API secret key (sk_live_/sk_test_)',
    pattern: /(?<![A-Za-z0-9_-])sk_(?:live|test)_[A-Za-z0-9_-]{8,}/,
  },
  {
    label: 'GitHub token (ghp_/gho_/ghu_/ghs_/ghr_)',
    pattern: /(?<![A-Za-z0-9_-])(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{8,}/,
  },
  {
    label: 'GitHub fine-grained PAT (github_pat_)',
    pattern: /(?<![A-Za-z0-9_-])github_pat_[A-Za-z0-9_]{12,}/,
  },
  {
    label: 'npm token (npm_)',
    pattern: /(?<![A-Za-z0-9_-])npm_[A-Za-z0-9_-]{8,}/,
  },
  {
    label: 'Farmslot token (fs_)',
    pattern: /(?<![A-Za-z0-9_-])fs_[A-Za-z0-9_-]{12,}/,
  },
  {
    label: 'Atlassian API token (ATATT)',
    pattern: /(?<![A-Za-z0-9_-])ATATT[A-Za-z0-9_=+-]{8,}/,
  },
  {
    label: 'AWS access key ID (AKIA)',
    pattern: /(?<![A-Za-z0-9_-])AKIA[0-9A-Z]{16}\b/,
  },
  {
    label: 'Slack token (xox*-)',
    pattern: /(?<![A-Za-z0-9_-])xox[baprs]-[A-Za-z0-9-]{10,}/,
  },
  {
    label: 'authorization credential header (Bearer/Basic)',
    pattern: /\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{12,}/i,
  },
];

function normalizeMemoryText(content: string): string {
  return content.replace(/\r\n/g, '\n');
}

/** Return the first matching secret rule label, or null when clean. Never returns the matched secret value. */
export function detectCopilotMemorySecret(content: string): string | null {
  for (const rule of COPILOT_MEMORY_SECRET_RULES) {
    if (rule.pattern.test(content)) return rule.label;
  }
  if (redactCommandCredentials(content).count > 0) {
    return 'provider token or credential assignment';
  }
  return null;
}

export function assertNoSecretsInCopilotMemory(content: string, field = 'MEMORY.md'): void {
  const match = detectCopilotMemorySecret(content);
  if (match) {
    throw new Error(
      `Refusing to write to ${field}: detected potential secret (${match}). Remove credentials before saving.`,
    );
  }
}

export function truncateUtf8ToBytes(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  const suffix = `\n… [truncated to ${maxBytes} bytes]`;
  const budget = Math.max(0, maxBytes - Buffer.byteLength(suffix, 'utf8'));
  let end = text.length;
  while (end > 0 && Buffer.byteLength(text.slice(0, end), 'utf8') > budget) {
    end = Math.floor(end * 0.9);
  }
  while (end < text.length && Buffer.byteLength(text.slice(0, end + 1), 'utf8') <= budget) {
    end += 1;
  }
  return `${text.slice(0, end)}${suffix}`;
}

/** Redact credentials, PEM blocks, and known API tokens from Co-Pilot prose files. */
export function redactCopilotSecretText(content: string): string {
  let safe = normalizeMemoryText(String(redactCopilotValue(content)));
  // Strip entire PEM private key blocks (including truncated ones without an END marker) so key bodies never leak.
  safe = safe.replace(
    /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g,
    '[REDACTED]',
  );
  safe = redactCommandCredentials(safe).text;
  for (const rule of COPILOT_MEMORY_SECRET_RULES) {
    const flags = rule.pattern.flags.includes('g') ? rule.pattern.flags : `${rule.pattern.flags}g`;
    safe = safe.replace(new RegExp(rule.pattern.source, flags), '[REDACTED]');
  }
  return safe;
}

/** Redact secrets and enforce the 16 KB UTF-8 byte bound before injecting MEMORY.md into bootstrap.md. */
export function formatCopilotMemoryForBootstrap(content: string): string {
  const trimmed = redactCopilotSecretText(content).trim();
  if (!trimmed) return '';
  return truncateUtf8ToBytes(trimmed, MAX_COPILOT_MEMORY_BYTES);
}

async function readRegularFileNoFollow(
  filePath: string,
): Promise<{ content: string; info: Stats } | null> {
  const noFollowFlag = fsConstants.O_NOFOLLOW ?? 0;
  let handle;
  try {
    handle = await open(filePath, fsConstants.O_RDONLY | noFollowFlag);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return null;
    if (code === 'ELOOP') {
      throw new Error(`Refusing to access symlinked Co-Pilot memory file: ${filePath}`);
    }
    throw error;
  }
  try {
    const info = await handle.stat();
    if (!info.isFile()) {
      throw new Error(`Co-Pilot memory path is not a regular file: ${filePath}`);
    }
    const content = await handle.readFile('utf8');
    return { content, info };
  } finally {
    await handle.close();
  }
}

async function assertRegularFileOrMissing(filePath: string): Promise<Stats | null> {
  try {
    const info = await lstat(filePath);
    if (info.isSymbolicLink()) {
      throw new Error(`Refusing to access symlinked Co-Pilot memory file: ${filePath}`);
    }
    if (!info.isFile()) {
      throw new Error(`Co-Pilot memory path is not a regular file: ${filePath}`);
    }
    return info;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

async function writeAtomicPrivateFile(
  store: CopilotRuntimeStore,
  targetPath: string,
  content: string,
): Promise<Stats> {
  await store.ensure();
  await assertRegularFileOrMissing(targetPath);
  const temporaryPath = `${targetPath}.tmp.${process.pid}.${randomUUID()}`;
  await writeFile(temporaryPath, content, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
  try {
    await assertRegularFileOrMissing(targetPath);
    await rename(temporaryPath, targetPath);
    await chmod(targetPath, 0o600);
    const info = await lstat(targetPath);
    if (info.isSymbolicLink() || !info.isFile()) {
      throw new Error(`Co-Pilot memory file changed unexpectedly: ${targetPath}`);
    }
    return info;
  } catch (error) {
    await unlink(temporaryPath).catch(() => undefined);
    throw error;
  }
}

async function readMemoryConfigEnabled(store: CopilotRuntimeStore): Promise<boolean> {
  const file = await readRegularFileNoFollow(store.memoryConfigPath);
  if (!file) return false;
  let parsed: unknown;
  try {
    parsed = JSON.parse(file.content);
  } catch {
    throw new Error(`Invalid Co-Pilot memory config JSON at ${store.memoryConfigPath}`);
  }
  if (
    !parsed ||
    typeof parsed !== 'object' ||
    typeof (parsed as Partial<PersistedCopilotMemoryConfig>).enabled !== 'boolean'
  ) {
    throw new Error(`Invalid Co-Pilot memory config shape at ${store.memoryConfigPath}`);
  }
  return (parsed as PersistedCopilotMemoryConfig).enabled;
}

async function writeMemoryConfigEnabled(
  store: CopilotRuntimeStore,
  enabled: boolean,
): Promise<void> {
  const payload: PersistedCopilotMemoryConfig = {
    schemaVersion: 1,
    enabled,
  };
  await writeAtomicPrivateFile(
    store,
    store.memoryConfigPath,
    `${JSON.stringify(payload, null, 2)}\n`,
  );
}

export async function readCopilotMemory(
  store: CopilotRuntimeStore,
): Promise<CopilotMemoryGetResult> {
  const [enabled, file] = await Promise.all([
    readMemoryConfigEnabled(store),
    readRegularFileNoFollow(store.memoryPath),
  ]);
  if (!file) {
    return {
      path: store.memoryPath,
      enabled,
      content: '',
      byteLength: 0,
      maxBytes: MAX_COPILOT_MEMORY_BYTES,
    };
  }
  const content = normalizeMemoryText(file.content);
  return {
    path: store.memoryPath,
    enabled,
    content,
    byteLength: Buffer.byteLength(content, 'utf8'),
    maxBytes: MAX_COPILOT_MEMORY_BYTES,
    updatedAt: file.info.mtime.toISOString(),
  };
}

export async function writeCopilotMemory(
  store: CopilotRuntimeStore,
  params: CopilotMemorySetParams,
): Promise<CopilotMemorySetResult> {
  if (!params || typeof params !== 'object') {
    throw new Error('Invalid Co-Pilot MEMORY.md update payload');
  }
  if (params.enabled === undefined && params.content === undefined) {
    throw new Error('Provide enabled and/or content when updating Co-Pilot memory');
  }
  if (params.enabled !== undefined && typeof params.enabled !== 'boolean') {
    throw new Error('Co-Pilot memory enabled flag must be a boolean');
  }
  if (params.content !== undefined && typeof params.content !== 'string') {
    throw new Error('Co-Pilot memory content must be a string');
  }

  // Config-only opt-out must succeed even if MEMORY.md is currently unreadable or symlinked.
  if (params.enabled === false && params.content === undefined) {
    await writeMemoryConfigEnabled(store, false);
    const existingFile = await readRegularFileNoFollow(store.memoryPath).catch(() => null);
    const content = existingFile ? normalizeMemoryText(existingFile.content) : '';
    return {
      path: store.memoryPath,
      enabled: false,
      content,
      byteLength: Buffer.byteLength(content, 'utf8'),
      maxBytes: MAX_COPILOT_MEMORY_BYTES,
      ...(existingFile ? { updatedAt: existingFile.info.mtime.toISOString() } : {}),
      bootstrapRefreshed: true,
      restartRecommended: true,
    };
  }

  const current = await readCopilotMemory(store);
  const nextEnabled = params.enabled ?? current.enabled;

  let normalizedContent: string | undefined;
  if (params.content !== undefined) {
    normalizedContent = normalizeMemoryText(params.content);
    assertNoSecretsInCopilotMemory(normalizedContent);
    const byteLength = Buffer.byteLength(normalizedContent, 'utf8');
    if (byteLength > MAX_COPILOT_MEMORY_BYTES) {
      throw new Error(
        `MEMORY.md exceeds maximum size of ${MAX_COPILOT_MEMORY_BYTES} bytes (received ${byteLength} bytes). Prune stale entries and save again.`,
      );
    }
  }

  let nextContent = current.content;
  let nextUpdatedAt = current.updatedAt;

  // Order multi-file writes fail-safe: disable config before writing content on opt-out,
  // and write content before enabling config on opt-in so partial failures never expose unready notes.
  if (params.enabled === false) {
    await writeMemoryConfigEnabled(store, false);
  }
  if (normalizedContent !== undefined) {
    const info = await writeAtomicPrivateFile(store, store.memoryPath, normalizedContent);
    nextContent = normalizedContent;
    nextUpdatedAt = info.mtime.toISOString();
  }
  if (params.enabled === true) {
    await writeMemoryConfigEnabled(store, true);
  }

  return {
    path: store.memoryPath,
    enabled: nextEnabled,
    content: nextContent,
    byteLength: Buffer.byteLength(nextContent, 'utf8'),
    maxBytes: MAX_COPILOT_MEMORY_BYTES,
    ...(nextUpdatedAt ? { updatedAt: nextUpdatedAt } : {}),
    bootstrapRefreshed: true,
    restartRecommended: true,
  };
}

function extractBulletText(line: string): string | null {
  const match = line.match(/^\s*[-*•]\s+(.*)$/);
  return match ? match[1]!.trim() : null;
}

export function appendEntryToMemoryMarkdown(
  existing: string,
  rawEntry: string,
  rawSection?: string,
): { content: string; duplicate: boolean } {
  const cleanedEntry = normalizeMemoryText(rawEntry)
    .replace(/^\s*[-*•]\s+/, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleanedEntry) {
    throw new Error('Co-Pilot memory entry cannot be empty');
  }

  const cleanedSection = rawSection
    ? normalizeMemoryText(rawSection)
        .replace(/^#+\s*/, '')
        .replace(/\s+/g, ' ')
        .trim()
    : '';
  const bullet = `- ${cleanedEntry}`;
  const trimmedExisting = normalizeMemoryText(existing).trimEnd();

  if (cleanedSection) {
    if (!trimmedExisting) {
      return { content: `## ${cleanedSection}\n${bullet}\n`, duplicate: false };
    }
    const lines = trimmedExisting.split('\n');
    const targetLower = cleanedSection.toLowerCase();
    const headingIdx = lines.findIndex((line) => {
      const match = line.match(/^##\s+(.+?)\s*$/);
      return Boolean(match && match[1]!.trim().toLowerCase() === targetLower);
    });

    if (headingIdx >= 0) {
      let sectionEnd = lines.length;
      for (let i = headingIdx + 1; i < lines.length; i += 1) {
        if (/^#{1,2}\s+/.test(lines[i]!)) {
          sectionEnd = i;
          break;
        }
      }
      for (let i = headingIdx + 1; i < sectionEnd; i += 1) {
        if (extractBulletText(lines[i]!) === cleanedEntry) {
          return { content: existing, duplicate: true };
        }
      }
      let insertAfter = headingIdx;
      for (let i = sectionEnd - 1; i > headingIdx; i -= 1) {
        if (lines[i]!.trim().length > 0) {
          insertAfter = i;
          break;
        }
      }
      const nextLines = [...lines];
      nextLines.splice(insertAfter + 1, 0, bullet);
      return { content: `${nextLines.join('\n')}\n`, duplicate: false };
    }

    return {
      content: `${trimmedExisting}\n\n## ${cleanedSection}\n${bullet}\n`,
      duplicate: false,
    };
  }

  if (!trimmedExisting) {
    return { content: `${bullet}\n`, duplicate: false };
  }

  const lines = trimmedExisting.split('\n');
  if (lines.some((line) => extractBulletText(line) === cleanedEntry)) {
    return { content: existing, duplicate: true };
  }
  return { content: `${trimmedExisting}\n${bullet}\n`, duplicate: false };
}

export async function appendCopilotMemory(
  store: CopilotRuntimeStore,
  params: CopilotMemoryAppendParams,
): Promise<CopilotMemoryAppendResult> {
  if (!params || typeof params !== 'object') {
    throw new Error('Invalid Co-Pilot MEMORY.md append payload');
  }
  if (typeof params.entry !== 'string') {
    throw new Error('Co-Pilot memory entry must be a string');
  }
  if (params.section !== undefined && typeof params.section !== 'string') {
    throw new Error('Co-Pilot memory section must be a string');
  }

  assertNoSecretsInCopilotMemory(params.entry, 'MEMORY.md entry');
  if (params.section !== undefined) {
    assertNoSecretsInCopilotMemory(params.section, 'MEMORY.md section');
  }

  const current = await readCopilotMemory(store);
  if (!current.enabled) {
    throw new Error(
      'Co-Pilot memory is disabled (opt-in). Enable it via copilot.memory.set ({ enabled: true }) or Command Center before appending.',
    );
  }

  const appended = appendEntryToMemoryMarkdown(current.content, params.entry, params.section);
  if (appended.duplicate) {
    return {
      ...current,
      appended: false,
      duplicate: true,
      bootstrapRefreshed: false,
      restartRecommended: false,
    };
  }

  assertNoSecretsInCopilotMemory(appended.content);
  const nextBytes = Buffer.byteLength(appended.content, 'utf8');
  if (nextBytes > MAX_COPILOT_MEMORY_BYTES) {
    throw new Error(
      `Appending this entry would exceed the ${MAX_COPILOT_MEMORY_BYTES}-byte MEMORY.md cap (${nextBytes} / ${MAX_COPILOT_MEMORY_BYTES} bytes). Curate or prune older entries and rewrite via copilot.memory.set.`,
    );
  }

  const info = await writeAtomicPrivateFile(store, store.memoryPath, appended.content);
  return {
    path: store.memoryPath,
    enabled: current.enabled,
    content: appended.content,
    byteLength: nextBytes,
    maxBytes: MAX_COPILOT_MEMORY_BYTES,
    updatedAt: info.mtime.toISOString(),
    appended: true,
    duplicate: false,
    bootstrapRefreshed: true,
    restartRecommended: true,
  };
}
