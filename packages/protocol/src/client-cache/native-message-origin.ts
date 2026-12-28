/** Who wrote a message that sits in the operator's place in the transcript. */
export interface NativeUserMessageOrigin {
  kind: 'operator' | 'worker' | 'watch';
  /** What a reply calls its author. */
  name: string;
  /** The badge on the message. */
  label: string;
}

const OPERATOR: NativeUserMessageOrigin = { kind: 'operator', name: 'You', label: 'You' };

const RELAY_PREFIX = /^\s*\[from:([^\n]*)/iu;
/** The gateway adds this to a sender that is waiting for an answer; it is not part of the name. */
const WAITING_SUFFIX = /\s\|\s*waiting\s*$/iu;
const WATCH_PREFIX = /^\s*\[watch:([a-z][a-z-]*)\]/u;

/** Names are free text and may hold brackets, so the tag ends where its own bracket closes. */
function relaySender(text: string): string | undefined {
  const line = RELAY_PREFIX.exec(text)?.[1];
  if (line === undefined) return undefined;
  let depth = 1;
  for (let index = 0; index < line.length; index++) {
    if (line[index] === '[') depth++;
    else if (line[index] === ']' && --depth === 0) return line.slice(0, index);
  }
  // A name with an unmatched bracket never balances: the first closing one is the best guess.
  const end = line.indexOf(']');
  return end < 0 ? undefined : line.slice(0, end);
}

/**
 * Tells the operator's own messages from relays another session sent and wakes a watch queued.
 * The leading tag is the only record of it: the gateway checks the sender's session claim, writes
 * the tag, and drops the claim before the message is stored.
 */
export function classifyNativeUserMessage(text: string): NativeUserMessageOrigin {
  const watch = WATCH_PREFIX.exec(text)?.[1];
  if (watch) {
    const label = `Watch · ${watch}`;
    return { kind: 'watch', name: label, label };
  }
  const sender = relaySender(text)?.replace(WAITING_SUFFIX, '').trim();
  return sender ? { kind: 'worker', name: sender, label: `From ${sender}` } : OPERATOR;
}
