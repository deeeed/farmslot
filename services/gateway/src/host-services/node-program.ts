import { readFileSync } from 'node:fs';

import type { SlotVars } from '../core/config.js';
import { execOnSlot } from '../core/exec.js';
import { farmNodeCommand } from '../core/farm-node.js';
import { shellQuote } from '../core/tmux.js';

const RESULT_MARKER = 'FARMSLOT_NODE_PROGRAM_RESULT ';

/**
 * A `scripts/lib/*.mjs` program with a `main(request)` export and only Node builtins. Read once, so
 * a checkout that moves under a running gateway cannot change what it sends.
 */
export function loadNodeProgram(url: URL): string {
  return readFileSync(url, 'utf8');
}

/** Run a self-contained program on the slot's host with the farm's Node and return its JSON result. */
export async function runNodeProgram<T>(
  vars: SlotVars,
  source: string,
  request: unknown,
  options: { timeout: number },
): Promise<T> {
  const program = `${source}\nconsole.log(${JSON.stringify(RESULT_MARKER)} + JSON.stringify(await main(JSON.parse(Buffer.from(process.argv[1], 'base64').toString('utf8')))));\n`;
  const argument = Buffer.from(JSON.stringify(request)).toString('base64');
  const result = await execOnSlot(
    vars,
    farmNodeCommand(`--input-type=module -e ${shellQuote(program)} ${argument}`, vars),
    { cwd: '/', timeout: options.timeout },
  );
  const line = result.stdout.split('\n').find((entry) => entry.startsWith(RESULT_MARKER));
  if (result.exitCode !== 0 || !line) {
    const reason = /^\w*Error: .*$/m.exec(result.stderr)?.[0] ?? result.stderr.trim();
    throw new Error(`Node program failed on ${vars.machine} (exit ${result.exitCode}): ${reason}`);
  }
  return JSON.parse(line.slice(RESULT_MARKER.length)) as T;
}
