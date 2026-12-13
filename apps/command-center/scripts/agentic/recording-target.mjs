// What a recipe video records, and with which recorder.

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import { cdpListenerPids } from '@farmslot/adapter-web/browser-cdp';
import { createCaptureHelperVideoRecorder, createCdpVideoRecorder } from '@farmslot/recipe-runner';
import { listCdpTargets } from '@farmslot/recipe-runner/runtime/cdp';

import { drivablePages } from '../cdp-tabs.mjs';

const execFileAsync = promisify(execFile);

// The recipe Chrome's pid on its CDP port. lsof runs synchronously, so its wait is
// bounded. A timeout fails the recording: falling back to the shared window title
// could record the operator's own Command Center window instead.
export async function pidListeningOnPort(port, listenerPids = cdpListenerPids) {
  try {
    return listenerPids(port, undefined, { deadline: Date.now() + 5000 })[0];
  } catch (error) {
    if (error?.code === 'CDP_TIMEOUT') {
      throw new Error(
        `Could not prove which process holds CDP port ${port} (lsof timed out), so the recording window is unknown. Next: rerun, or pass --record-pid <pid> or --record-window-name <name>.`,
        { cause: error },
      );
    }
    // No listener proof (lsof missing or nothing listening): record by window instead.
    return undefined;
  }
}

export async function resolveWebVideoRecorder(cdpPort, captureHelperPath, tabId, drivesPage) {
  // capture-helper records the browser's largest window, which can be the slot's own tab.
  if (tabId) return createCdpVideoRecorder({ cdpPort });
  // A busy host capture slot falls back to CDP at once instead of waiting for it.
  const captureRecorder = createCaptureHelperVideoRecorder({
    captureHelperPath,
    captureSlotWaitMs: 0,
  });
  const captureDoctor = await captureRecorder.doctor?.();
  if (captureDoctor?.ok) return captureRecorder;
  const cdpRecorder = createCdpVideoRecorder(
    drivesPage ? { cdpPort, urlIncludes: '#fleet' } : { cdpPort },
  );
  const cdpDoctor = await cdpRecorder.doctor();
  if (cdpDoctor.ok) {
    // Be precise: doctor failure is not "not installed". Common causes: PATH in the
    // recipe child, stale CAPTURE_HELPER_PATH, off-screen window at record time.
    console.warn(
      `[run-recipe] capture-helper video doctor not ok (code=${captureDoctor?.code ?? 'unknown'}; ${captureDoctor?.message ?? 'no message'}). Falling back to ${cdpRecorder.name}. This does NOT mean capture-helper is uninstalled — verify with: command -v capture-helper && capture-helper doctor --json`,
    );
    return cdpRecorder;
  }
  throw new Error(
    `No web video recorder available. capture-helper doctor: code=${captureDoctor?.code ?? 'unknown'} message=${captureDoctor?.message ?? 'unknown'}. CDP: ${cdpDoctor.message}. Verify capture-helper with: command -v capture-helper && capture-helper doctor --json`,
  );
}

export async function resolveRecordingTarget(options, deps = {}) {
  const pidOnPort = deps.pidListeningOnPort ?? pidListeningOnPort;
  const captureTarget = deps.resolveCaptureHelperTarget ?? resolveCaptureHelperTarget;
  if (options.recordPid > 0) {
    return { kind: 'pid', pid: options.recordPid };
  }
  // Only an EXPLICITLY configured window name may pick a window by title. The old
  // default 'Farmslot Command Center' is shared by every slot's UI and the operator's
  // own browser tabs, so matching it implicitly recorded the wrong window (e.g. ff-2's
  // recipe video captured mme-5). Without an explicit name we anchor on the recipe's
  // own CDP Chrome (cdpPort) — deterministic and slot-specific.
  const explicitWindowName =
    options.recordWindowName || process.env.FARMSLOT_RECORD_WINDOW_NAME || '';
  const appName = options.recordAppName;
  if (explicitWindowName) {
    try {
      const parsed = await captureTarget([
        '--app-name',
        appName,
        '--window-name',
        explicitWindowName,
      ]);
      if (parsed.selected?.id != null) {
        return { kind: 'window-id', windowId: String(parsed.selected.id) };
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.warn(
        `[run-recipe] capture-helper window resolve failed (${explicitWindowName}): ${message}`,
      );
    }
  }
  const cdpPid = await pidOnPort(options.cdpPort);
  if (cdpPid) return { kind: 'pid', pid: cdpPid };
  return {
    kind: 'app-window',
    appName,
    windowName: explicitWindowName || 'Farmslot Command Center',
  };
}

/**
 * The tab to record for a recipe whose commands drive the browser. The runner does not know which
 * tab they use, so it records a named tab or the only one, and never picks between several.
 */
function commandRecordingTab(tabs, uiUrl, { recordPid, recordWindowName }) {
  if (recordPid > 0 || recordWindowName)
    throw new Error(
      'This run records a browser tab, so it cannot record the process or window you named. Remove --record-pid, --record-window-name and FARMSLOT_RECORD_WINDOW_NAME, or make `capture-helper doctor` pass.',
    );
  const { origin } = new URL(uiUrl);
  const pages = drivablePages(tabs).filter(
    ({ url }) => URL.canParse(url) && new URL(url).origin === origin,
  );
  if (pages.length === 1) return pages[0].id;
  const found = pages.map(({ id, url }) => `\n  ${id} ${url}`).join('');
  throw new Error(
    `Cannot tell which tab to record: ${pages.length} tabs match ${origin}. Set FARMSLOT_CDP_TARGET to the id of the tab the recipe's commands use, or leave only that tab open.${found}`,
  );
}

// capture-helper records a process or window. The CDP recorder records a tab: the run's own, the
// one a recipe's commands use, or without either the first on #fleet, whatever the target says.
export async function resolveRunRecordingTarget(recorderName, options, deps = {}) {
  const { tabId, cdpPort, uiUrl, drivesPage } = options;
  const page = (targetId) => ({ kind: 'cdp-page', host: '127.0.0.1', port: cdpPort, targetId });
  if (tabId) return page(tabId);
  if (recorderName === 'capture-helper') return resolveRecordingTarget(options, deps);
  if (!drivesPage)
    return page(commandRecordingTab(await listCdpTargets('127.0.0.1', cdpPort), uiUrl, options));
  return resolveRecordingTarget(options, { ...deps, pidListeningOnPort: async () => undefined });
}

function parseCaptureHelperJson(stdout, stderr = '') {
  const combined = `${stdout}\n${stderr}`.trim();
  if (!combined) return null;
  const lines = combined.split('\n').map((line) => line.trim());
  const singleLine = lines.find((line) => line.startsWith('{') && line.endsWith('}'));
  if (singleLine) {
    try {
      return JSON.parse(singleLine);
    } catch {
      // fall through
    }
  }
  const start = combined.indexOf('{');
  const end = combined.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(combined.slice(start, end + 1));
  } catch {
    return null;
  }
}

export function captureHelperBin() {
  return (
    process.env.CAPTURE_HELPER_PATH ?? process.env.SITEED_CAPTURE_HELPER_BIN ?? 'capture-helper'
  );
}

export async function resolveCaptureHelperTarget(selectorArgs) {
  const { stdout, stderr } = await execFileAsync(captureHelperBin(), [
    'resolve',
    ...selectorArgs,
    '--json',
  ]);
  const parsed = parseCaptureHelperJson(stdout, stderr);
  if (!parsed) {
    throw new Error(`${stdout}\n${stderr}`.trim() || 'capture-helper resolve returned no JSON');
  }
  return parsed;
}
