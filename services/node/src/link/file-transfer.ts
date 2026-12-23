import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { link, lstat, mkdir, open, realpath, rename, rm, unlink } from 'node:fs/promises';
import path from 'node:path';

import {
  NodeLinkFailure,
  type NodeLinkFileCommitInput,
  type NodeLinkWriteFilesInput,
} from '@farmslot/protocol';

import { fsHash, fsWriteChunk } from '../commands/fs.js';

import {
  closeTransferDirectory,
  openTransferDirectory,
  placeTransferPath,
  removeAbandonedTransfers,
  stagedFile,
  type TransferPlace,
} from './transfer-staging.js';

/** Throws once the command lost its grant or was cancelled; runs before every effect. */
type AssertAdmitted = () => void;

const alreadyExists = (error: unknown): boolean =>
  error instanceof Error && 'code' in error && error.code === 'EEXIST';

/** Refuse static parent/final symlinks as well as lexical escapes before reusing file adapters. */
export async function checkPath(root: string, relative: string): Promise<void> {
  if ((await realpath(root)) !== path.resolve(root))
    throw new NodeLinkFailure('POLICY_REFUSED', 'Admitted file root must be canonical.');
  let current = root;
  for (const part of relative.split('/').filter((part) => part && part !== '.')) {
    current = path.join(current, part);
    try {
      if ((await lstat(current)).isSymbolicLink())
        throw new NodeLinkFailure('POLICY_REFUSED', 'File operation refuses a symlink component.');
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return;
      throw error;
    }
  }
}

async function sync(file: string): Promise<void> {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/** Moves a synced staged file into place; false when a create-only destination already exists. */
async function publish(staged: string, destination: string, createOnly?: boolean) {
  await sync(staged);
  if (createOnly) {
    try {
      await link(staged, destination);
    } catch (error) {
      if (!alreadyExists(error)) throw error;
      await unlink(staged);
      return false;
    }
    await unlink(staged);
  } else await rename(staged, destination);
  await sync(path.dirname(destination));
  return true;
}

export async function beginTransfer(place: TransferPlace): Promise<{ ok: true }> {
  await removeAbandonedTransfers(place);
  await openTransferDirectory(place);
  return { ok: true };
}

export async function writeTransferFiles(
  input: NodeLinkWriteFilesInput,
  commandId: string,
  assertAdmitted: AssertAdmitted,
): Promise<{ ok: true; count: number }> {
  const { root } = input;
  const transfer = createHash('sha256').update(commandId).digest('hex');
  const place = await placeTransferPath(root, stagedFile(transfer, 'files'));
  const directory = { root: place.root, relPath: path.dirname(place.relPath) };
  await checkPath(directory.root, directory.relPath);
  await openTransferDirectory(directory);
  let count = 0;
  try {
    for (const [index, file] of input.files.entries()) {
      const relative = path.join(input.relPath, file.path);
      const relPath = path.join(directory.relPath, String(index));
      const destination = path.join(root, relative);
      await checkPath(root, relative);
      await checkPath(directory.root, relPath);
      assertAdmitted();
      await fsWriteChunk({
        root: directory.root,
        relPath,
        offset: 0,
        content: file.content,
        truncate: true,
        ...(file.mode !== undefined ? { mode: file.mode } : {}),
      });
      await mkdir(path.dirname(destination), { recursive: true });
      await checkPath(root, relative);
      assertAdmitted();
      if (await publish(path.join(directory.root, relPath), destination, input.createOnly)) count++;
    }
  } finally {
    await rm(path.join(directory.root, directory.relPath), { recursive: true, force: true });
  }
  return { ok: true, count };
}

export async function commitTransfer(
  input: NodeLinkFileCommitInput,
  place: TransferPlace,
  assertAdmitted: AssertAdmitted,
): Promise<{ committed: boolean; sha256: string }> {
  const fingerprint = await fsHash(place);
  if (fingerprint.sha256 !== input.sha256 || fingerprint.size !== input.size)
    throw new NodeLinkFailure(
      'TRANSFER_INTEGRITY',
      'Staged file differs from its admitted source.',
    );
  assertAdmitted();
  const destination = path.join(input.root, input.destinationRelPath);
  await mkdir(path.dirname(destination), { recursive: true });
  await checkPath(input.root, input.destinationRelPath);
  const committed = await publish(
    path.join(place.root, place.relPath),
    destination,
    input.createOnly,
  );
  await closeTransferDirectory(input.root, place);
  return { committed, sha256: input.sha256 };
}
