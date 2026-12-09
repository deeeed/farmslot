import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { mock } from 'node:test';

// Child-shell tests do not own PTYs or tmux operations. Keep the real PTY
// module out of their dependency graph.
const forbidden = (): never => {
  throw new Error('unexpected PTY operation in isolated test');
};
mock.module('./pty-stream.js', {
  namedExports: {
    // Startup may register an exit listener; registration launches no PTY or tmux process.
    onPtyExit: () => {},
    ptyExitHandlerCountForTests: forbidden,
    subscribePty: forbidden,
    unsubscribePty: forbidden,
    unsubscribeAllPty: forbidden,
    writePty: forbidden,
    writeLinkedPty: async () => false,
    resizePty: forbidden,
    redrawPty: forbidden,
    hasPty: forbidden,
    getLinkedPtyTarget: () => undefined,
    reinitTmuxSession: forbidden,
  },
});

// Cover absolute tmux binaries and shell snippets as well as PATH lookups.
for (const method of [
  'execFile',
  'execFileSync',
  'spawn',
  'spawnSync',
  'exec',
  'execSync',
] as const) {
  const original = childProcess[method];
  mock.method(childProcess, method, (...args: unknown[]) => {
    if (
      args
        .flat()
        .some((arg) => typeof arg === 'string' && /(?:^|[\s/'"])tmux(?:$|[\s;'"|&)])/.test(arg))
    ) {
      throw new Error('unexpected tmux invocation in isolated test');
    }
    return Reflect.apply(original, childProcess, args);
  });
}
syncBuiltinESMExports();
