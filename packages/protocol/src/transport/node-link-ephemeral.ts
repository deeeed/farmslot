import type { NodeLinkCommand, NodeLinkPriority } from './node-link.js';
import type { NodeLinkGrant, NodeLinkOperationRequest } from './node-link-operations.js';

/**
 * Everything after the bare command is optional and sent only to a node that advertises it:
 * `grant` needs `ephemeral`, `durable` needs `inlineGrant`, `streamWindow` needs `streamWindow`, `stdin` needs `stdin`.
 */
export interface NodeLinkCommandEnvelope {
  command: NodeLinkCommand;
  priority?: NodeLinkPriority;
  /** Authorizes this one command inline. It runs with a memory-only receipt unless `durable`. */
  grant?: NodeLinkGrant;
  /** The inline grant's command keeps its durable receipt, as after `node.link.authorize`. */
  durable?: true;
  /** Unacknowledged stream bytes this gateway accepts for the command. */
  streamWindow?: number;
  /** Written to a `process.run` command's stdin. Never part of the command, which both sides save. */
  stdin?: string;
}

const PLAIN_ATTACH_STEPS = new Set(['select-window', 'select-pane', 'attach-session']);

/** tmux splits commands on an argument that ends in `;`, and runs `#(...)` in a format as shell. */
const isPlainArgument = (argument: string) => !argument.endsWith(';') && !argument.includes('#(');

/** Exact shapes only: other flags of these commands write to a pane or a client. */
function isTmuxProbe(args: string[]): boolean {
  if (!args.every(isPlainArgument)) return false;
  if (args[0] === 'capture-pane') {
    if (args[1] !== '-t' || !args[2] || args[2].startsWith('-') || args[3] !== '-p') return false;
    return (
      args.length === 4 || (args.length === 6 && args[4] === '-S' && /^-\d{1,6}$/.test(args[5]!))
    );
  }
  const shape = args.map((arg, index) => (index > 0 && !arg.startsWith('-') ? '*' : arg)).join(' ');
  return [
    'has-session -t *',
    'list-sessions',
    'list-sessions -F *',
    'display-message -p -t * *',
  ].includes(shape);
}

/** `if-shell -F -t <target> <format> 'attach-session -t <target>' 'display-message -p <text>'`. */
function isVerifiedAttach(args: string[]): boolean {
  if (args.length !== 7 || args[0] !== 'if-shell' || args[1] !== '-F' || args[2] !== '-t')
    return false;
  return (
    isPlainArgument(args[3]!) &&
    isPlainArgument(args[4]!) &&
    /^attach-session -t [^;{}\n]+$/.test(args[5]!) &&
    /^display-message -p '[^';{}#\n]*'$/.test(args[6]!)
  );
}

/** `[select-window -t <t> ;] [select-pane -t <t> ;] attach-session -t <session>`. */
function isPlainAttach(args: string[]): boolean {
  let last: string | undefined;
  for (let i = 0; i < args.length; i += 4) {
    const [step, flag, target, separator] = args.slice(i, i + 4);
    if (step === undefined || !PLAIN_ATTACH_STEPS.has(step) || flag !== '-t') return false;
    if (target === undefined || !isPlainArgument(target)) return false;
    if (separator !== undefined && separator !== ';') return false;
    if (separator === ';' && i + 4 >= args.length) return false;
    if (last === 'attach-session') return false;
    last = step;
  }
  return last === 'attach-session';
}

/**
 * Requests whose loss leaves nothing to reconcile: a read, or a terminal attachment that ends with
 * its connection. Both sides check it, so neither can run a mutation without a durable receipt.
 */
export function isEphemeralNodeLinkRequest(
  request: Pick<NodeLinkOperationRequest, 'operation' | 'input'>,
): boolean {
  if (request.operation === 'system.which' || request.operation === 'file.inspect') return true;
  if (request.operation !== 'process.run' || !('argv' in request.input)) return false;
  const [binary, ...args] = request.input.argv;
  if (!binary || !/^(?:.*\/)?tmux$/.test(binary)) return false;
  return request.input.terminal ? isPlainAttach(args) || isVerifiedAttach(args) : isTmuxProbe(args);
}
