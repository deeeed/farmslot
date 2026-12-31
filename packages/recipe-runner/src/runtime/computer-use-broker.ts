// computer-use-broker.ts: a recipe's connection to the node service that holds the Mac (ADR-090).
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { promisify } from 'node:util';

import {
  COMPUTER_USE_BROKER_SOCKET,
  COMPUTER_USE_CREDENTIAL_FILE,
  type ComputerUseBrokerReply,
  type ComputerUseBrokerRequest,
  type ComputerUseBrokerStatus,
  computerUseRuntimeDir,
} from '@farmslot/protocol';

import { RecipeExecutionError } from '../core/failure.js';

const execFileAsync = promisify(execFile);
const CALL_TIMEOUT_MS = 30_000;

/** The recipe asked for something the rules forbid; everything else is the Mac's state. */
const HARNESS_CODES = new Set([
  'TOOL_NOT_ALLOWED',
  'LOCKED_INPUT_FORBIDDEN',
  'FOREGROUND_FORBIDDEN',
  'WINDOW_TARGET_REQUIRED',
  'ARGUMENT_NOT_ALLOWED',
  'DRIVER_REFUSED',
  'bounded_resource_outside_manifest',
]);

export function failure(code: string, message: string): RecipeExecutionError {
  const cause = HARNESS_CODES.has(code) ? 'harness' : 'environment';
  return new RecipeExecutionError(cause, `computer use: ${code}: ${message}`, { code });
}

const notLeased = () =>
  failure(
    'COMPUTER_USE_NOT_LEASED',
    'this checkout does not hold the Mac. Run the recipe through Farmslot with its computer-use capability.',
  );

/** The lease's secret, which the node leaves in the leased checkout. */
export async function readCredential(projectRoot: string): Promise<string> {
  const { stdout } = await execFileAsync('git', [
    '-C',
    projectRoot,
    'rev-parse',
    '--absolute-git-dir',
  ]);
  return readFile(path.join(stdout.trim(), COMPUTER_USE_CREDENTIAL_FILE), 'utf8').catch(
    (error: NodeJS.ErrnoException) => {
      throw error.code === 'ENOENT' ? notLeased() : error;
    },
  );
}

export function askBroker(
  request: ComputerUseBrokerRequest,
  signal?: AbortSignal,
): Promise<ComputerUseBrokerReply> {
  const uid = process.getuid?.();
  if (process.platform !== 'darwin' || uid === undefined)
    throw failure('COMPUTER_USE_UNSUPPORTED', 'this recipe needs a Mac.');
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    const socket = net.connect({
      path: path.join(computerUseRuntimeDir(uid), COMPUTER_USE_BROKER_SOCKET),
      ...(signal ? { signal } : {}),
    });
    socket.setTimeout(CALL_TIMEOUT_MS, () =>
      socket.destroy(failure('COMPUTER_USE_TIMEOUT', 'the node service did not answer.')),
    );
    socket.once('connect', () => socket.write(`${JSON.stringify(request)}\n`));
    socket.on('data', (chunk) => chunks.push(chunk));
    socket.once('error', (error: NodeJS.ErrnoException) =>
      reject(error.code === 'ENOENT' || error.code === 'ECONNREFUSED' ? notLeased() : error),
    );
    socket.once('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')) as ComputerUseBrokerReply);
      } catch (error) {
        reject(new Error('the node service sent an unreadable answer', { cause: error }));
      }
    });
  });
}

export async function computerUseLeaseStatus(
  projectRoot: string,
): Promise<ComputerUseBrokerStatus> {
  return leaseStatus(await readCredential(projectRoot));
}

export async function leaseStatus(credential: string): Promise<ComputerUseBrokerStatus> {
  const reply = await askBroker({ op: 'status', credential });
  if (!reply.ok) throw failure(reply.code, reply.message);
  if (!('status' in reply)) throw new Error('the node service answered a different question');
  return reply.status;
}
