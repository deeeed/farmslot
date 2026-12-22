// bin/farmslot.mjs points TSX at this CLI's own tsconfig before it loads anything. A command run for
// the caller must not inherit that: its own tsx would resolve this CLI's packages instead of the
// caller's.

const TSX_SETTINGS = ['TSX_TSCONFIG_PATH', 'TSX_DISABLE_CACHE'] as const;

/** The environment as the caller had it. */
export function callerEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const saved: unknown = Reflect.get(globalThis, Symbol.for('farmslot.callerTsxEnv'));
  // Absent when the CLI was not started by its launcher: then nothing was replaced.
  if (typeof saved !== 'object' || saved === null) return env;
  const restored = { ...env };
  for (const name of TSX_SETTINGS) {
    const value: unknown = Reflect.get(saved, name);
    if (typeof value === 'string') restored[name] = value;
    else delete restored[name];
  }
  return restored;
}
