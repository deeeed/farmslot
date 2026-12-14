// chat-format.ts — human-readable terminal table and transcript rendering for `farmslot chat`.

import type { NativeSessionInfo } from '@farmslot/protocol';
import { summarizeNativeQueuedFollowUp } from '@farmslot/protocol/native-session-models/queued-followups';

import { bold, cyan, dim, green, magenta, red, yellow } from '../colors.js';
import { TableRenderer } from '../table.js';

import {
  type ChatPendingRequestSummary,
  type ChatSessionSummary,
  type ChatTurnSummary,
  type ChatWaitOutcome,
  formatInteractiveCardsPlainText,
  sanitizeTerminalText,
} from './chat-model.js';
import type { summarizeQueuedMessages } from './chat-summary.js';
import type { ChatUnconfirmedMessage } from './chat-turns.js';

function colorSessionStatus(status: NativeSessionInfo['state']): string {
  if (status === 'idle') return green(status);
  if (status === 'running' || status === 'starting') return cyan(status);
  if (status === 'waiting') return yellow(status);
  if (status === 'failed') return red(status);
  return dim(status);
}

function formatSessionStatusCell(s: ChatSessionSummary): { plain: string; styled: string } {
  if (s.isCopilot && s.copilotStatus) {
    const plain =
      s.copilotStatus === 'running' && s.status === 'waiting'
        ? 'copilot · waiting'
        : `copilot · ${s.copilotStatus}`;
    const styled =
      s.copilotStatus === 'running'
        ? s.status === 'waiting'
          ? yellow(plain)
          : green(plain)
        : s.copilotStatus === 'starting' || s.copilotStatus === 'reconnecting'
          ? cyan(plain)
          : s.copilotStatus === 'failed' || s.copilotStatus === 'ambiguous'
            ? red(plain)
            : yellow(plain);
    return { plain, styled };
  }
  return { plain: s.status, styled: colorSessionStatus(s.status) };
}

function styleSessionCost(s: Pick<ChatSessionSummary, 'costLabel' | 'costSource'>): string {
  if (!s.costLabel) return dim('-');
  return s.costSource === 'estimated' ? dim(s.costLabel) : s.costLabel;
}

export function renderSessionTable(sessions: ChatSessionSummary[]): string {
  if (sessions.length === 0) return dim('No Farmslot Chat sessions found.');
  const showCost = sessions.some((s) => Boolean(s.costLabel));
  const table = new TableRenderer();
  table
    .addColumn('NAME')
    .addColumn('ID')
    .addColumn('STATUS')
    .addColumn('QUEUED')
    .addColumn('RUNNER')
    .addColumn('MODEL', { shrinkable: true, minWidth: 10 });
  if (showCost) table.addColumn('COST');
  table.addColumn('NODE').addColumn('SLOT').addColumn('CWD', { shrinkable: true, minWidth: 16 });
  for (const s of sessions) {
    const displayName = s.isCopilot
      ? s.name && s.name.toLowerCase() !== 'copilot'
        ? `[copilot] ${s.name}`
        : 'copilot'
      : (s.name ?? '-');
    const displayId = s.isCopilot && s.id === 'gateway-copilot' ? '-' : s.id.slice(0, 8);
    const statusCell = formatSessionStatusCell(s);
    const queued = String(s.queuedCount ?? '?');
    const plain = [
      displayName,
      displayId,
      statusCell.plain,
      queued,
      s.runner,
      s.model ?? '-',
      ...(showCost ? [s.costLabel ?? '-'] : []),
      s.executionNodeId,
      s.slotId ?? '-',
      s.cwd,
    ];
    const styled = [
      s.isCopilot ? bold(magenta(displayName)) : s.name ? bold(cyan(s.name)) : dim('-'),
      dim(displayId),
      statusCell.styled,
      queued,
      s.runner,
      s.model ?? '-',
      ...(showCost ? [styleSessionCost(s)] : []),
      s.executionNodeId,
      s.slotId ? cyan(s.slotId) : dim('-'),
      s.cwd,
    ];
    table.addRow(plain, styled);
  }
  return table.render();
}

/** What `farmslot chat read` returns. */
export interface ChatReadResult {
  session: ChatSessionSummary;
  turns: ChatTurnSummary[];
  totalTurns: number;
  /** Sent into a running turn and never confirmed by the runner; they may or may not have run. */
  unconfirmedMessages: ChatUnconfirmedMessage[];
  queuedMessages: ReturnType<typeof summarizeQueuedMessages>;
  pendingRequests: ChatPendingRequestSummary[];
  cursor: number;
  incomplete?: boolean;
}

export function renderReadTranscript(result: Omit<ChatReadResult, 'cursor'>): string {
  const s = result.session;
  const titleLabel = s.isCopilot
    ? s.name && s.name.toLowerCase() !== 'copilot'
      ? `[copilot] ${s.name}`
      : 'copilot'
    : (s.name ?? s.id.slice(0, 8));
  const statusCell = formatSessionStatusCell(s);
  const costSegment = s.costLabel ? ` · ${styleSessionCost(s)}` : '';
  const header = `${bold(s.isCopilot ? magenta(titleLabel) : titleLabel)} · ${s.runner}${s.model ? ` (${s.model})` : ''} · ${statusCell.styled}${costSegment} · ${dim(s.executionNodeId)}`;
  const lines: string[] = [header, dim(s.cwd), ''];
  if (result.incomplete) {
    lines.push(
      yellow(
        'Warning: journal exceeded page cap; newer events exist beyond this snapshot. Use `farmslot rpc native.session.read` with an explicit cursor.',
      ),
    );
  }
  if (result.turns.length === 0) {
    lines.push(dim('No turns recorded yet.'));
  } else {
    if (result.totalTurns > result.turns.length) {
      lines.push(dim(`Showing last ${result.turns.length} of ${result.totalTurns} turns:`));
    }
    for (const turn of result.turns) {
      if (turn.userText) {
        lines.push(`${bold(cyan('You:'))} ${sanitizeTerminalText(turn.userText)}`);
      }
      for (const tool of turn.tools) {
        const label = sanitizeTerminalText(tool.title ?? tool.command ?? tool.name);
        lines.push(
          `  ${dim(`[${sanitizeTerminalText(tool.name)}:${sanitizeTerminalText(tool.status)}]`)} ${label}`,
        );
      }
      if (turn.assistantText.trim()) {
        lines.push(
          `${bold(green(`${s.runner}:`))} ${sanitizeTerminalText(formatInteractiveCardsPlainText(turn.assistantText.trim()))}`,
        );
      }
      for (const err of turn.errors) {
        lines.push(`  ${red(`error: ${sanitizeTerminalText(err)}`)}`);
      }
      lines.push('');
    }
  }
  for (const { text, submittedAt } of result.unconfirmedMessages)
    lines.push(
      `${yellow(`You (delivery unconfirmed, sent ${submittedAt}):`)} ${sanitizeTerminalText(text)}`,
    );
  appendQueuedMessages(lines, result);
  if (result.pendingRequests.length > 0) {
    lines.push(yellow(`Pending requests (${result.pendingRequests.length}):`));
    for (const req of result.pendingRequests) {
      lines.push(`  [${req.type}] ${req.requestId}: ${sanitizeTerminalText(req.title)}`);
      if (req.detail) lines.push(`    ${dim(sanitizeTerminalText(req.detail))}`);
    }
  }
  return lines.join('\n').trimEnd();
}

export function renderChatWait(result: ChatWaitOutcome, afterSend = false): string {
  const lines = [
    afterSend
      ? `Outcome: ${bold(result.outcome)}`
      : `${bold(result.session.name ?? result.session.id.slice(0, 8))}: ${bold(result.outcome)} (${result.session.status})`,
  ];
  if (result.lastAssistantText)
    lines.push(sanitizeTerminalText(formatInteractiveCardsPlainText(result.lastAssistantText)));
  if (result.pendingRequests.length) {
    const label = afterSend
      ? `Blocked on ${result.pendingRequests.length} pending request(s)`
      : 'Pending requests';
    const requests = result.pendingRequests.map(
      (r) => `${r.requestId} (${sanitizeTerminalText(r.title)})`,
    );
    lines.push(yellow(`${label}: ${requests.join(', ')}`));
  }
  return lines.join('\n');
}

function appendQueuedMessages(
  lines: string[],
  result: Pick<ChatReadResult, 'queuedMessages' | 'session'>,
) {
  const shown = result.queuedMessages.length;
  const total = result.session.queuedCount ?? shown;
  if (!total && !shown) return;
  lines.push(yellow(`Queued messages (${total > shown ? `${shown} of ${total} shown` : shown}):`));
  for (const item of result.queuedMessages) {
    const label = item.steered ? 'interrupting' : item.state;
    lines.push(
      `  [${sanitizeTerminalText(item.commandId)} · ${label}] ${sanitizeTerminalText(summarizeNativeQueuedFollowUp(item))}`,
    );
  }
}
