// What this node can capture, declared to the gateway at registration: capture-helper's own
// doctor decides, and only on macOS.
import type { RecipeRuntimeCapabilityDeclaration } from '@farmslot/protocol';

import { captureHelperPath } from './commands/capture-helper-path.js';
import { exec } from './commands/exec.js';
import { helperSpawnEnv } from './commands/screen-helper-process.js';

/** Runs `discover` at most once at a time: callers that overlap share the running one. */
export function shareDiscovery<T>(discover: () => Promise<T>): () => Promise<T> {
  let running: Promise<T> | undefined;
  return () =>
    (running ??= discover().finally(() => {
      running = undefined;
    }));
}

interface CaptureHelperDoctorDocument {
  ok?: boolean;
  checks?: Array<{ ok?: boolean; required?: boolean; code?: string; message?: string }>;
}

async function collectCaptureCapabilities(): Promise<RecipeRuntimeCapabilityDeclaration[]> {
  if (process.platform !== 'darwin') {
    return captureCapabilities('unsupported', 'capture-helper capture is macOS-only');
  }
  try {
    const helper = shellQuote(captureHelperPath());
    // The broker this starts holds the host's capture lock while idle: on another socket it would
    // refuse the node's own streams for the first seconds after a (re)connect.
    const socket = shellQuote(helperSpawnEnv(2).CAPTURE_HELPER_SOCKET ?? '');
    const { stdout, stderr, exitCode } = await exec({
      cmd: `CAPTURE_HELPER_SOCKET=${socket} ${helper} doctor --json`,
      timeout: 10_000,
      maxBuffer: 1024 * 1024,
    });
    if (exitCode !== 0) {
      throw new Error(stderr.trim() || stdout.trim() || `exit ${exitCode}`);
    }
    const doctor = JSON.parse(stdout) as CaptureHelperDoctorDocument;
    if (doctor.ok === false) {
      const failed = (doctor.checks ?? []).filter((check) => check.required && !check.ok);
      const reason =
        failed
          .map((check) => check.message ?? check.code)
          .filter(Boolean)
          .join('; ') || 'capture-helper doctor reported required failures';
      return captureCapabilities('unsupported', reason);
    }
    return captureCapabilities('supported');
  } catch (error) {
    // Capability discovery is recoverable: report unsupported status so the gateway can show
    // the install/permission problem instead of hiding the node.
    return captureCapabilities(
      'unsupported',
      `capture-helper doctor failed: ${errorMessage(error)}`,
    );
  }
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function captureCapabilities(
  status: RecipeRuntimeCapabilityDeclaration['status'],
  reason?: string,
): RecipeRuntimeCapabilityDeclaration[] {
  const unsupported = status === 'unsupported';
  return [
    {
      capability: 'capture.screenshot',
      status,
      provider: 'capture-helper',
      ...(unsupported ? { reason } : { platforms: ['macos'], artifactTypes: ['image/png'] }),
    },
    {
      capability: 'capture.stream',
      status,
      provider: 'capture-helper',
      ...(unsupported ? { reason } : { platforms: ['macos'], modes: ['framed-h264'] }),
    },
    {
      capability: 'record.video',
      status,
      provider: 'capture-helper',
      ...(unsupported
        ? { reason }
        : { platforms: ['macos'], modes: ['full_run'], artifactTypes: ['video/mp4'] }),
    },
  ];
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * The node's capture capabilities. Never rejects. Connection attempts that overlap share one
 * discovery, so a reconnect never starts a second doctor while one is running.
 */
export const discoverCaptureCapabilities = shareDiscovery(collectCaptureCapabilities);
