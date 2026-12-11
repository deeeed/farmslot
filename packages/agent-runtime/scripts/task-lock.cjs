'use strict';
// A lock in a task directory, for marks that read, check and replace task state that parallel
// marks share.
//
// The lock is a directory holding one empty file named by its owner's `<pid>-<nonce>` token,
// so a refused mark writes nothing in the task. Every step is one atomic filesystem operation:
// - acquire renames a prepared directory, token inside, onto the lock name. It fails while the
//   lock holds a token, and replaces it only when it is empty, so a lock never has an owner
//   other than the one who placed it;
// - release, or a waiter clearing an owner that has exited, unlinks that exact token file,
//   which succeeds for one caller only, then removes the directory, which fails if a new owner
//   has already renamed its own into place.
// A caller killed at any point leaves either a token naming an exited process, which the next
// waiter clears, or an empty lock, which the next acquire replaces.

const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

function ownerPid(token) {
  return Number(token.split('-')[0]);
}

function ownerExited(token) {
  const pid = ownerPid(token);
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    if (error.code === 'ESRCH') return true;
    // EPERM: the pid runs under another user.
    if (error.code === 'EPERM') return false;
    throw error;
  }
}

/**
 * The lock at `lock`. `kind` names it in the error for a path that is not one, and `refuse`
 * builds the errors it throws.
 */
function taskLock(lock, { kind, refuse = (message) => new Error(message) }) {
  const notALock = () => refuse(`${lock} is not a ${kind}; remove it, then retry`);

  function tryLock(token) {
    const prepared = `${lock}.${token}`;
    fs.mkdirSync(prepared);
    fs.writeFileSync(path.join(prepared, token), '');
    try {
      fs.renameSync(prepared, lock);
      return true;
    } catch (error) {
      if (error.code === 'ENOTEMPTY' || error.code === 'EEXIST') return false;
      if (error.code === 'ENOTDIR') throw notALock();
      throw error;
    } finally {
      fs.rmSync(prepared, { recursive: true, force: true });
    }
  }

  /** The owner tokens in the lock: one while it is held, none while it is free or being cleared. */
  function tokens() {
    try {
      return fs.readdirSync(lock);
    } catch (error) {
      if (error.code === 'ENOENT') return [];
      if (error.code === 'ENOTDIR') throw notALock();
      throw error;
    }
  }

  /** Unlink one token, then the lock if that left it empty. */
  function release(token) {
    try {
      fs.unlinkSync(path.join(lock, token));
    } catch (error) {
      // Another caller removed this token first.
      if (error.code === 'ENOENT') return;
      throw error;
    }
    try {
      fs.rmdirSync(lock);
    } catch (error) {
      // A new owner has already taken the emptied lock, or another caller removed it.
      if (error.code === 'ENOTEMPTY' || error.code === 'EEXIST' || error.code === 'ENOENT') return;
      throw error;
    }
  }

  /** This process's token once it holds the lock; null when `waitMs` passed first. */
  function acquire(waitMs) {
    const token = `${process.pid}-${randomUUID()}`;
    const deadline = Date.now() + waitMs;
    while (!tryLock(token)) {
      // A mark that exited while holding the lock left its token: clear it for the next acquire.
      for (const held of tokens()) if (ownerExited(held)) release(held);
      if (Date.now() > deadline) return null;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
    return token;
  }

  return {
    acquire,
    release,
    /** The pids that hold the lock. */
    owners: () => tokens().map(ownerPid),
    holder: () => {
      const [token] = tokens();
      return token ? `process ${ownerPid(token)}` : 'another mark';
    },
  };
}

module.exports = { taskLock };
