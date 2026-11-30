// methods/dispatch/slot-file-write.ts — Write text files into local or remote slot workspaces.

import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { execOnSlot, isLocal, type loadSlotVars, slotWriteFiles } from '../../core/index.js';
import { usesNodeLink } from '../../fleet/node-link-policy.js';

export async function writeTextFileOnSlot(
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  relativePath: string,
  content: string,
  options?: { commandId?: string; noRetry?: boolean; writeId?: string },
): Promise<void> {
  const targetPath = `${vars.remoteRepo}/${relativePath}`;
  const parentDir = path.dirname(targetPath);

  if (isLocal(vars.host, vars.machine) && !usesNodeLink(vars.machine)) {
    await mkdir(parentDir, { recursive: true });
    await writeFile(targetPath, content, 'utf-8');
    return;
  }

  // Remote fallback uses python3 for lossless base64 writes. Our managed Linux/macOS
  // nodes already depend on python3 for automation, and this avoids complex shell
  // escaping for arbitrarily large text payloads.
  const payload = Buffer.from(content, 'utf-8').toString('base64');
  const writeTagArg = options?.writeId
    ? ` ${JSON.stringify(`farmslot-snap-write=${options.writeId}`)}`
    : '';
  const remoteScript = [
    `python3 -${writeTagArg} <<'PY'`,
    'from pathlib import Path',
    'import base64',
    `target = Path(${JSON.stringify(targetPath)})`,
    `target.parent.mkdir(parents=True, exist_ok=True)`,
    `target.write_bytes(base64.b64decode(${JSON.stringify(payload)}))`,
    'PY',
  ].join('\n');
  const execOpts =
    options?.commandId || options?.noRetry
      ? {
          ...(options.commandId ? { commandId: options.commandId } : {}),
          ...(options.noRetry || options.commandId ? { noRetry: true } : {}),
        }
      : undefined;
  const result = execOpts
    ? await execOnSlot(vars, remoteScript, execOpts)
    : await execOnSlot(vars, remoteScript);
  if (result.exitCode !== 0) {
    throw new Error(
      `Cannot write ${targetPath}: remote command exited ${result.exitCode}. ${result.stderr || result.stdout}`,
    );
  }
}

/** Write a potentially multi-megabyte artifact without a shell-string or Python round-trip. */
export async function writeLargeTextFileOnSlot(
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  relativePath: string,
  content: string,
  options?: {
    nodeRequest?: (
      method: string,
      params: unknown,
      opts?: { timeout?: number; requireSameConnection?: boolean },
    ) => Promise<unknown>;
  },
): Promise<void> {
  const targetPath = `${vars.remoteRepo}/${relativePath}`;
  const parentDir = path.dirname(targetPath);
  const locality = options?.nodeRequest ? { ...vars, nodeRequest: options.nodeRequest } : vars;
  await slotWriteFiles(locality, parentDir, [
    {
      path: path.basename(targetPath),
      content: Buffer.from(content, 'utf-8').toString('base64'),
    },
  ]);
}
