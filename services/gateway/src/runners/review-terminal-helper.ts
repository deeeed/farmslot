import { readFile } from 'node:fs/promises';

/**
 * Node argv that runs the gateway's review-terminal control code beside a task's
 * frozen runtime. Control code comes from the owning gateway, even for a pre-change
 * retained task, and resolves that task's unchanged dependencies without rewriting it.
 * The launch input, environment included, goes on the helper's stdin, never on this argv.
 */
export async function reviewTerminalHelperArgv(script: string): Promise<string[]> {
  const control = await readFile(
    new URL('../../../../packages/agent-runtime/scripts/review-terminal.cjs', import.meta.url),
    'utf8',
  );
  return [
    'node',
    '-e',
    'const [code,file]=process.argv.slice(1);process.argv=[process.execPath,file];new Function("require",code)(require("node:module").createRequire(file));',
    control,
    script,
  ];
}
