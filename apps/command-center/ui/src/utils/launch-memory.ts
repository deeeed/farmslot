// Where this person last launched a terminal or chat, shared by CLI Terminal and New Chat through
// the gateway's per-identity preferences.
import { type LaunchMemory, launchRecord, type RecentLaunchFolder } from '@farmslot/protocol';

import { getState } from '../state.js';

import { resolveLocalGatewayMachine } from './local-gateway-machine.js';
import { readOperatorPrefs, saveOperatorPrefs } from './operator-prefs.js';

/** Chat calls the gateway's own machine `local`; terminals and this memory use its name. */
export function launchNodeId(nodeId: string): string {
  if (nodeId !== 'local') return nodeId;
  return resolveLocalGatewayMachine(getState().fleet?.slots) ?? nodeId;
}

export function readLaunchMemory(): LaunchMemory {
  const { lastNodeId, recentFolders } = readOperatorPrefs()['launch.memory'];
  // A launch made before the fleet had loaded is kept under `local`.
  const folders = new Map<string, RecentLaunchFolder>();
  for (const { nodeId, path } of recentFolders) {
    const folder = { nodeId: launchNodeId(nodeId), path };
    const key = `${folder.nodeId}\0${path}`;
    if (!folders.has(key)) folders.set(key, folder);
  }
  return { lastNodeId: launchNodeId(lastNodeId), recentFolders: [...folders.values()] };
}

/** Remembers a launch that succeeded, for the person signed in now. */
export async function rememberLaunch(nodeId: string, path: string): Promise<void> {
  const launch = launchRecord(launchNodeId(nodeId), path);
  if (!launch) return;
  try {
    await saveOperatorPrefs({ 'launch.memory': launch });
  } catch (error) {
    // The launch itself worked and has left the form: only the next form's default is older.
    console.warn('[launch-memory] could not remember this launch:', error);
  }
}
