import os from 'node:os';
import path from 'node:path';

/**
 * The agent-device state dir a recipe on `device` runs with (daemon, sessions, runner). The
 * recipe runner and the Companion lease cleanup both read it here, so they cannot disagree.
 */
export function resolveAgentDeviceStateDir(
  device: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const deviceKey = device.replace(/[^a-zA-Z0-9._-]/gu, '-');
  return path.resolve(
    env.FARMSLOT_AGENT_DEVICE_STATE_DIR ??
      path.join(os.tmpdir(), 'farmslot-agent-device', deviceKey),
  );
}
