import type { NodeExecParams } from '@farmslot/protocol';

/** Validate an `exec` request from the gateway into the parameters `exec` runs with. */
export function parseNodeExecParams(params: Record<string, unknown>): NodeExecParams {
  if (params.requestScoped !== undefined && typeof params.requestScoped !== 'boolean') {
    throw new Error('requestScoped must be a boolean');
  }
  const requestScoped = params.requestScoped === true;
  const closeoutTimeoutMs = params.closeoutTimeoutMs;
  if (
    closeoutTimeoutMs !== undefined &&
    (typeof closeoutTimeoutMs !== 'number' ||
      !Number.isInteger(closeoutTimeoutMs) ||
      closeoutTimeoutMs < 1 ||
      closeoutTimeoutMs > 300_000)
  ) {
    throw new Error('closeoutTimeoutMs must be an integer from 1 to 300000.');
  }
  const hasCmd = typeof params.cmd === 'string';
  const hasArgv = Array.isArray(params.argv);
  if (hasCmd === hasArgv) {
    throw new Error('exec requires exactly one of cmd or argv');
  }
  let command: { cmd: string } | { argv: string[] };
  if (hasCmd) {
    command = { cmd: params.cmd as string };
  } else {
    const rawArgv = params.argv;
    if (!Array.isArray(rawArgv)) throw new Error('exec requires exactly one of cmd or argv');
    const argv = rawArgv.map((arg: unknown) => {
      if (typeof arg !== 'string') {
        throw new Error('exec argv must contain only strings');
      }
      return arg;
    });
    if (argv.length === 0) throw new Error('exec argv must contain at least one element');
    command = { argv };
  }
  const environment = params.environment;
  if (environment !== undefined && environment !== 'login' && environment !== 'service')
    throw new Error('exec environment must be login or service');
  const stdin = params.stdin;
  if (stdin !== undefined && typeof stdin !== 'string')
    throw new Error('exec stdin must be a string');
  return {
    ...command,
    cwd: typeof params.cwd === 'string' ? params.cwd : undefined,
    timeout: typeof params.timeout === 'number' ? params.timeout : undefined,
    maxBuffer: typeof params.maxBuffer === 'number' ? params.maxBuffer : undefined,
    ...(stdin !== undefined ? { stdin } : {}),
    ...(environment ? { environment } : {}),
    ...(typeof closeoutTimeoutMs === 'number' ? { closeoutTimeoutMs } : {}),
    ...(requestScoped ? { requestScoped: true } : {}),
  };
}
