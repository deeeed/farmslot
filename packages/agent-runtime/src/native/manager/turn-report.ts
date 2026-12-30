// What a chat's turns produced, noted as its events are written: the start of the last assistant
// message, and the PRs its own `gh pr create` calls opened. The gateway reads both from the session
// record, so telling a parent about a finished turn never pages a transcript.
import {
  type NativeSessionCreatedPr,
  type NativeSessionTool,
  parseGitHubPrWorkLinkFromUrl,
} from '@farmslot/protocol';

import type { NativeEventInput } from '../types.js';

import type { SessionRecord } from './types.js';

/** Characters kept of the last assistant message. */
export const LAST_TURN_TEXT_MAX = 280;
const CREATED_PRS_MAX = 20;
/** `gh`, its flags, then `pr create`, where a shell starts a command or a wrapper runs one. */
const PR_CREATE_RE =
  /(?:^|[\s;&|(/])gh(?:\s+-{1,2}[\w-]+(?:[= ][^\s-]\S*)?)*\s+pr\s+create(?=\s|\)|$)/m;
/** `zsh -lc '<script>'`, as a runner reports the shell it ran a command in. */
const SHELL_RE = /^\s*\S*sh\s+-\w*c\s+(['"])([\s\S]*)\1\s*$/;
const HEREDOC_RE = /<<-?\s*(['"]?)(\w+)\1[^\n]*\n[\s\S]*?\n\s*\2\b/g;
const QUOTED_RE = /'[^']*'|"(?:\\[\s\S]|[^"\\])*"/g;
/** What `gh pr create` prints above the URL of the PR its branch already has. */
const ALREADY_OPEN_RE = /already exists/i;

/**
 * Whether the command's own success and output are those of `gh pr create`: it is the last command
 * of the script, with no pipe or fallback. Text in quotes and here-documents runs nothing.
 */
function opensPr(command: string | undefined): boolean {
  if (!command) return false;
  const script = (SHELL_RE.exec(command)?.[2] ?? command)
    .replace(HEREDOC_RE, '')
    .replace(QUOTED_RE, '""')
    .replace(/\\\n/g, ' ')
    .trim();
  const create = PR_CREATE_RE.exec(script);
  if (!create) return false;
  const rest = script.slice(create.index + create[0].length).replace(/\d?>&\d/g, '');
  return !/[;&|\n]/.test(rest);
}

/** The text of a tool result: a string, or the text parts of a content list. */
function outputText(output: unknown): string {
  if (typeof output === 'string') return output;
  if (!Array.isArray(output)) return '';
  return output
    .map((part: unknown) =>
      part && typeof part === 'object' && 'text' in part && typeof part.text === 'string'
        ? part.text
        : '',
    )
    .join('\n');
}

/**
 * The PR a completed `gh pr create` printed. `gh` prints the new PR's URL on a line of its own, and
 * nothing else in the output counts: text that merely mentions a PR never makes a link.
 */
export function createdPrOf(
  tool: Pick<NativeSessionTool, 'output' | 'status'> | undefined,
  command = '',
): NativeSessionCreatedPr | undefined {
  if (!tool || tool.status === 'failed' || !opensPr(command)) return undefined;
  const output = outputText(tool.output);
  if (ALREADY_OPEN_RE.test(output)) return undefined;
  for (const line of output.split('\n').reverse()) {
    const pr = parseGitHubPrWorkLinkFromUrl(line);
    if (pr) return { repo: pr.repo, number: pr.number };
  }
  return undefined;
}

function noteCreatedPr(record: SessionRecord, { tool, nativeId }: NativeEventInput): void {
  // A runner may name the command only when the call starts.
  const started = nativeId ? record.prCreateCalls?.get(nativeId) : undefined;
  if (nativeId) record.prCreateCalls?.delete(nativeId);
  const { info } = record;
  const pr = createdPrOf(tool, tool?.command ?? started);
  const known = info.createdPrs ?? [];
  if (!pr || known.some(({ repo, number }) => repo === pr.repo && number === pr.number)) return;
  info.createdPrs = [...known, pr].slice(-CREATED_PRS_MAX);
}

/** Notes one event on the record. Only a turn's bounds and a new PR change the session's info. */
export function noteTurnReport(
  record: SessionRecord,
  event: NativeEventInput & { at: string },
): void {
  if (record.info.workerManaged) return;
  if (event.type === 'turn.started') {
    delete record.info.lastTurnText;
    delete record.info.lastTurnFailed;
    record.turnText = undefined;
    record.prCreateCalls = undefined;
  } else if (event.type === 'text.delta' && event.text) {
    // The kept start of a message is enough: its later deltas add nothing.
    const { turnText = '' } = record;
    if (turnText.length < LAST_TURN_TEXT_MAX * 2)
      record.turnText = `${turnText}${event.text}`.slice(0, LAST_TURN_TEXT_MAX * 2);
  } else if (event.type === 'tool.started') {
    record.turnText = undefined;
    const command = event.tool?.command;
    if (event.nativeId && command && opensPr(command))
      (record.prCreateCalls ??= new Map()).set(event.nativeId, command);
  } else if (event.type === 'tool.completed') {
    record.turnText = undefined;
    noteCreatedPr(record, event);
  } else if (event.type === 'turn.completed') {
    record.info.lastTurnEndedAt = event.at;
    if (event.status === 'failed') record.info.lastTurnFailed = true;
    keepTurnText(record);
  } else if (event.type === 'session.closed' && record.turnText) {
    record.info.lastTurnEndedAt = event.at;
    keepTurnText(record);
  }
}

function keepTurnText(record: SessionRecord): void {
  const text = record.turnText?.replace(/\s+/gu, ' ').trim();
  record.turnText = undefined;
  if (text) record.info.lastTurnText = clip(text);
  else delete record.info.lastTurnText;
}

function clip(text: string): string {
  const chars = [...text];
  return chars.length <= LAST_TURN_TEXT_MAX
    ? text
    : `${chars.slice(0, LAST_TURN_TEXT_MAX - 1).join('')}…`;
}
