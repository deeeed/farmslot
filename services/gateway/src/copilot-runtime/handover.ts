import { randomUUID } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { chmod, lstat, open, rename, unlink, writeFile } from 'node:fs/promises';

import { MAX_COPILOT_HANDOVER_BYTES, type NativeSessionEvent } from '@farmslot/protocol';
import type { NativeContextFillMetrics } from '@farmslot/protocol/client-cache';

import { redactCopilotSecretText, truncateUtf8ToBytes } from './memory.js';
import type { CopilotRuntimeStore } from './session-store.js';

const MAX_RECENT_TOPICS = 5;
const MAX_TOPIC_CHARS = 180;
const MAX_ASSISTANT_SUMMARY_CHARS = 900;
const MAX_TOUCHED_FILES = 8;

async function readRegularFileNoFollow(filePath: string): Promise<string | null> {
  const noFollowFlag = fsConstants.O_NOFOLLOW ?? 0;
  let handle;
  try {
    handle = await open(filePath, fsConstants.O_RDONLY | noFollowFlag);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return null;
    if (code === 'ELOOP') {
      throw new Error(`Refusing to access symlinked Co-Pilot handover file: ${filePath}`);
    }
    throw error;
  }
  try {
    const info = await handle.stat();
    if (!info.isFile()) {
      throw new Error(`Co-Pilot handover path is not a regular file: ${filePath}`);
    }
    return await handle.readFile('utf8');
  } finally {
    await handle.close();
  }
}

async function assertRegularFileOrMissing(filePath: string): Promise<void> {
  try {
    const info = await lstat(filePath);
    if (info.isSymbolicLink()) {
      throw new Error(`Refusing to access symlinked Co-Pilot handover file: ${filePath}`);
    }
    if (!info.isFile()) {
      throw new Error(`Co-Pilot handover path is not a regular file: ${filePath}`);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
}

function collapseOneLine(text: string, maxChars: number): string {
  const single = text.replace(/\s+/g, ' ').trim();
  if (single.length <= maxChars) return single;
  return `${single.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
}

function stripLargeFencedBlocks(text: string): string {
  return text.replace(/```[^\n]*\n[\s\S]*?```/g, '[omitted code/card block]').trim();
}

/** Redact secrets and enforce the 4 KB UTF-8 byte bound before injecting HANDOVER.md into bootstrap.md. */
export function formatCopilotHandoverForBootstrap(content: string): string {
  const trimmed = redactCopilotSecretText(content).trim();
  if (!trimmed) return '';
  return truncateUtf8ToBytes(trimmed, MAX_COPILOT_HANDOVER_BYTES);
}

/** Read the ephemeral HANDOVER.md file if present; returns empty string when absent. */
export async function readCopilotHandover(store: CopilotRuntimeStore): Promise<string> {
  const content = await readRegularFileNoFollow(store.handoverPath);
  return content ? content.replace(/\r\n/g, '\n') : '';
}

/** Atomically overwrite the ephemeral HANDOVER.md (0600, symlink-safe, redacted, capped at 4 KB). */
export async function writeCopilotHandover(
  store: CopilotRuntimeStore,
  content: string,
): Promise<string> {
  const safe = formatCopilotHandoverForBootstrap(content);
  const finalContent = safe ? `${safe}\n` : '';
  const bounded =
    Buffer.byteLength(finalContent, 'utf8') <= MAX_COPILOT_HANDOVER_BYTES
      ? finalContent
      : truncateUtf8ToBytes(safe, MAX_COPILOT_HANDOVER_BYTES);

  await store.ensure();
  await assertRegularFileOrMissing(store.handoverPath);
  const temporaryPath = `${store.handoverPath}.tmp.${process.pid}.${randomUUID()}`;
  await writeFile(temporaryPath, bounded, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
  try {
    await assertRegularFileOrMissing(store.handoverPath);
    await rename(temporaryPath, store.handoverPath);
    await chmod(store.handoverPath, 0o600);
    const info = await lstat(store.handoverPath);
    if (info.isSymbolicLink() || !info.isFile()) {
      throw new Error(`Co-Pilot handover file changed unexpectedly: ${store.handoverPath}`);
    }
    return bounded;
  } catch (error) {
    await unlink(temporaryPath).catch(() => undefined);
    throw error;
  }
}

export interface BuildCopilotHandoverInput {
  previousSessionId: string;
  rolledOverAt: string;
  rolloverReason: string;
  contextFill?: NativeContextFillMetrics | null;
  events?: readonly NativeSessionEvent[];
  /** True when earlier events were evicted from the retained buffer so partial reply tails can be skipped. */
  eventsTruncated?: boolean;
  pendingRequests?: readonly NativeSessionEvent[];
}

/**
 * Synthesize a bounded, deterministic ephemeral HANDOVER.md snapshot from the retiring native
 * session's recent events. Overwrites any previous rollover summary so active continuity never
 * accumulates unboundedly.
 */
export function buildCopilotHandoverMarkdown(input: BuildCopilotHandoverInput): string {
  const events = input.events ?? [];
  const lines: string[] = [
    '# Previous Session Handover',
    `- Previous session: \`${input.previousSessionId}\``,
    `- Rolled over at: ${input.rolledOverAt}`,
    `- Reason: ${input.rolloverReason}`,
  ];
  if (input.contextFill) {
    lines.push(`- Context at rollover: ${input.contextFill.detailLabel}`);
  }

  // Recent non-bootstrap operator prompts (redact full text BEFORE truncating so partial secrets never slip through).
  const operatorTopics: string[] = [];
  for (const event of events) {
    if (event.type !== 'command.submitted' || !event.text) continue;
    if (event.commandId?.startsWith('copilot-bootstrap:')) continue;
    if (event.commandId?.startsWith('copilot-compact:')) continue;
    const summary = collapseOneLine(redactCopilotSecretText(event.text), MAX_TOPIC_CHARS);
    if (summary) operatorTopics.push(summary);
  }
  const recentTopics = operatorTopics.slice(-MAX_RECENT_TOPICS);
  if (recentTopics.length > 0) {
    lines.push('', '### Recent operator topics');
    for (const topic of recentTopics) {
      lines.push(`- ${topic}`);
    }
  }

  // Assemble the latest non-bootstrap assistant reply from text.delta chunks (redact full reply BEFORE truncating).
  // When earlier events were evicted from the retained ring buffer, skip replies whose start (turn.started or
  // command.submitted) is outside the window so a partial secret tail (missing header/assignment prefix) is never copied.
  const observedReplyStarts = new Set<string>();
  for (const event of events) {
    if (event.type === 'turn.started' || event.type === 'command.submitted') {
      if (event.turnId) observedReplyStarts.add(event.turnId);
      if (event.commandId) observedReplyStarts.add(event.commandId);
    }
  }
  const repliesByKey = new Map<string, string[]>();
  const replyOrder: string[] = [];
  for (const event of events) {
    if (event.type !== 'text.delta' || !event.text) continue;
    if (event.commandId?.startsWith('copilot-bootstrap:')) continue;
    if (event.commandId?.startsWith('copilot-compact:')) continue;
    const key = event.turnId ?? event.commandId ?? 'latest';
    if (
      input.eventsTruncated &&
      !(
        (event.turnId && observedReplyStarts.has(event.turnId)) ||
        (event.commandId && observedReplyStarts.has(event.commandId))
      )
    ) {
      continue;
    }
    let chunks = repliesByKey.get(key);
    if (!chunks) {
      chunks = [];
      repliesByKey.set(key, chunks);
      replyOrder.push(key);
    }
    chunks.push(event.text);
  }
  const latestReplyKey = replyOrder.at(-1);
  if (latestReplyKey) {
    const rawReply = stripLargeFencedBlocks(
      redactCopilotSecretText((repliesByKey.get(latestReplyKey) ?? []).join('')),
    );
    const compactReply = collapseOneLine(rawReply, MAX_ASSISTANT_SUMMARY_CHARS);
    if (compactReply) {
      lines.push('', '### Latest active follow-up / summary', compactReply);
    }
  }

  // Latest plan/checklist (only open items or proposal summary; redact BEFORE truncating).
  let latestPlan: NativeSessionEvent['plan'];
  for (let i = events.length - 1; i >= 0; i -= 1) {
    if (events[i]?.type === 'plan.updated' && events[i]?.plan) {
      latestPlan = events[i]!.plan;
      break;
    }
  }
  if (latestPlan) {
    if (latestPlan.kind === 'checklist') {
      const openSteps = latestPlan.steps.filter((step) => step.status !== 'completed');
      if (openSteps.length > 0) {
        lines.push('', '### Open checklist items');
        for (const step of openSteps.slice(0, 6)) {
          lines.push(
            `- [${step.status}] ${collapseOneLine(redactCopilotSecretText(step.text), 160)}`,
          );
        }
      }
    } else if (latestPlan.text) {
      lines.push(
        '',
        '### Active proposal',
        collapseOneLine(redactCopilotSecretText(latestPlan.text), 300),
      );
    }
  }

  // Pending approval/question requests, if any existed when captured.
  const pendingRequests = input.pendingRequests ?? [];
  if (pendingRequests.length > 0) {
    lines.push('', '### Pending decisions / requests');
    for (const req of pendingRequests.slice(0, 5)) {
      const title = redactCopilotSecretText(req.request?.title ?? req.type);
      const detail = req.request?.detail
        ? ` — ${collapseOneLine(redactCopilotSecretText(req.request.detail), 120)}`
        : '';
      lines.push(`- ${collapseOneLine(title, 120)}${detail}`);
    }
  }

  // Recent touched workspace files from turn.changes.
  const touchedFiles = new Set<string>();
  for (let i = events.length - 1; i >= 0 && touchedFiles.size < MAX_TOUCHED_FILES; i -= 1) {
    const changes = events[i]?.changes;
    if (!changes?.files?.length) continue;
    for (const file of changes.files) {
      if (file.path) touchedFiles.add(`${file.status}: ${file.path}`);
      if (touchedFiles.size >= MAX_TOUCHED_FILES) break;
    }
  }
  if (touchedFiles.size > 0) {
    lines.push('', '### Recently touched files');
    for (const entry of touchedFiles) {
      lines.push(`- ${entry}`);
    }
  }

  return formatCopilotHandoverForBootstrap(lines.join('\n'));
}
