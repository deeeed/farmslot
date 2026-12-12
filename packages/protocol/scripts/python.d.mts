/** A real python3, or null; `/usr/bin/python3` counts only once Command Line Tools exist. */
export declare function pythonFor(input: {
  found: string;
  platform?: NodeJS.Platform;
  developerDir: () => string;
}): string | null;
export declare const PYTHON_TIMEOUT_MS: number;
/** null: no usable python3. undefined: a shim failed to answer; try again later. */
export declare function resolvePython(input?: {
  run?: (command: string, args: string[], env?: NodeJS.ProcessEnv) => string;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
}): string | null | undefined;
/** The resolved interpreter for every native probe in this process, or null. */
export declare function usablePython(): string | null;
