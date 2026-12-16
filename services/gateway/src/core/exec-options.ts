/** Options for a gateway command, local or on a slot's machine. */
export interface ExecOptions {
  cwd?: string;
  env?: Record<string, string>;
  timeout?: number;
  onOutput?: (stream: string, data: string) => void;
  onSpawn?: () => void;
  signal?: AbortSignal;
  closeoutTimeoutMs?: number;
  maxBuffer?: number;
  /** Remote only: fail instead of resending a command whose reply was lost. */
  noRetry?: boolean;
  /** Local commands only: written to the command's stdin, then closed, so it stays off argv. */
  stdin?: string;
}
