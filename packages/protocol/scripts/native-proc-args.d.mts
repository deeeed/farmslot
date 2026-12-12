/** Python source defining `read_native_proc_args(pid, include_environment=False)`. */
export declare const NATIVE_PROC_ARGS: string;
export declare function runNativeProcessProbe(
  source: string,
  pid: number,
  options?: { python?: () => string | null },
): unknown;
/** A macOS process's exact argv (and environment when asked), null when absent or denied. */
export declare function readNativeProcArgs(
  pid: number,
  options?: { includeEnvironment?: boolean; python?: () => string | null },
): { argv: string[]; env?: string[] } | null;
