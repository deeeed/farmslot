// Downloads and verifies an app update, then hands it to the swap helper when the app quits.
import { execFile } from 'node:child_process';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { checksumFor } from './update-assets.mjs';
import {
  extractApp,
  inspectInstallTarget,
  readPlistValue,
  verifyIdentity,
  verifySignature,
} from './update-bundle.mjs';
import { downloadFile, MAX_CHECKSUMS_BYTES, MAX_ZIP_BYTES } from './update-download.mjs';
import { fingerprintApp, launchSwap, takeSwapResult } from './update-swap.mjs';

const run = promisify(execFile);
const IDLE = { phase: 'idle', version: null, percent: null, error: null };

/** Remove a download. Electron's own `fs` opens `app.asar` as a folder, so it cannot delete an app. */
async function removeWorkDir(directory) {
  await run('/bin/rm', ['-rf', directory]);
}

export function createUpdateInstaller({
  currentVersion,
  executable,
  isPackaged,
  development = false,
  resultPath,
  onStateChange = () => {},
  allowLoopbackHttp = false,
  maxZipBytes = MAX_ZIP_BYTES,
  stallTimeoutMs,
  tempRoot = tmpdir(),
}) {
  let state = IDLE;
  let staged = null;
  let inflight = null;
  let controller = null;

  function setState(next) {
    state = { ...IDLE, ...next };
    onStateChange(state);
  }

  const inspectTarget = () => inspectInstallTarget({ executable, isPackaged, development });

  async function stage({ version, zip, checksums }, signal) {
    const target = await inspectTarget();
    if (!target.path) throw new Error(target.reason);
    const installed = await fingerprintApp(target.path);
    if ((await readPlistValue(target.path, 'CFBundleShortVersionString')) !== currentVersion) {
      throw new Error('Farmslot was replaced after it started. Quit and reopen it.');
    }
    const workDir = await mkdtemp(join(tempRoot, 'farmslot-update-'));
    try {
      const options = { signal, stallTimeoutMs, allowLoopbackHttp };
      const checksumsPath = join(workDir, 'SHA256SUMS');
      await downloadFile(checksums.url, checksumsPath, {
        ...options,
        maxBytes: MAX_CHECKSUMS_BYTES,
      });
      const expected = checksumFor(await readFile(checksumsPath, 'utf8'), zip.name);
      const zipPath = join(workDir, 'update.zip');
      const actual = await downloadFile(zip.url, zipPath, {
        ...options,
        maxBytes: maxZipBytes,
        onProgress: ({ received, total }) => {
          const percent = total ? Math.floor((received / total) * 100) : null;
          if (percent !== state.percent) setState({ phase: 'downloading', version, percent });
        },
      });
      if (actual !== expected) throw new Error('The update does not match its SHA-256 checksum.');
      setState({ phase: 'verifying', version });
      const app = await extractApp(zipPath, join(workDir, 'app'));
      const requirement = await verifySignature(app, target.path);
      await verifyIdentity(app, target.path, version);
      signal.throwIfAborted();
      return { app, installed, requirement, target: target.path, version, workDir };
    } catch (error) {
      await removeWorkDir(workDir);
      throw error;
    }
  }

  /** Download and verify an update. Resolves to the new state; a failure is a state, not a throw. */
  function install(assets) {
    if (inflight) return inflight;
    if (staged) return Promise.resolve(state);
    const { version } = assets;
    controller = new AbortController();
    const { signal } = controller;
    setState({ phase: 'downloading', version, percent: 0 });
    inflight = stage(assets, signal)
      .then(
        (result) => {
          staged = result;
          setState({ phase: 'ready', version });
        },
        (error) => {
          if (signal.aborted) setState(IDLE);
          else setState({ phase: 'error', version, error: error.message });
        },
      )
      .then(() => state)
      .finally(() => {
        inflight = null;
      });
    return inflight;
  }

  /** On quit: stop a running download, or start the helper that installs a verified update. */
  async function finish({ relaunch = false } = {}) {
    controller?.abort();
    await inflight;
    if (!staged) return false;
    const { app, ...update } = staged;
    staged = null;
    await launchSwap({ ...update, staged: app, resultPath, relaunch });
    return true;
  }

  /** At launch: report the last swap if it failed. */
  async function reportLastSwap() {
    const result = await takeSwapResult(resultPath);
    if (result?.outcome !== 'failed') return null;
    setState({ phase: 'error', version: result.version, error: result.message });
    return state;
  }

  return { finish, getState: () => state, inspectTarget, install, reportLastSwap };
}
