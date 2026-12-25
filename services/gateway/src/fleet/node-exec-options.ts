import type { ConnectedNode } from './machine-registry.js';

export interface NodeExecOpts {
  /** Scope the request to its original node connection and wait for closeout on abort. */
  signal?: AbortSignal;
  closeoutTimeoutMs?: number;
  timeout?: number;
  onOutput?: (stream: string, data: string) => void;
  onDispatch?: (node: ConnectedNode) => void;
  maxBuffer?: number;
  /** Fail instead of resending after a lost reply: the command may already have run. */
  noRetry?: boolean;
  /** Written to the command's stdin, keeping it off argv. */
  stdin?: string;
}

/** An older node drops `stdin`, and the command would run without its input. */
export function assertNodeTakesStdin(node: ConnectedNode, stdin: string | undefined): void {
  if (stdin !== undefined && !node.nativeSessions?.supportsExecStdin)
    throw new Error(
      `Node ${node.machine} needs an update before it can pass command input on stdin.`,
    );
}
