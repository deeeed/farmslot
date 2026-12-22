// New Chat's half of the launch memory it shares with CLI Terminal.
import {
  launchFoldersFor,
  type NativeSessionInfo,
  type RecentLaunchFolder,
} from '@farmslot/protocol';

import { getState } from '../../../state.js';
import { launchNodeId, readLaunchMemory, rememberLaunch } from '../../../utils/launch-memory.js';
import { operatorPrefs } from '../../../utils/operator-prefs.js';
import { matchCatalogNode, rememberedLaunch } from '../native-launch-folders.js';
import { expandCustomFolderPath } from '../native-workspace-picker-model.js';

import { chooseCustomLaunch, chooseLaunch } from './native-session-view-launch-effects.js';
import { resolveDefaultLaunchChoice, resolveLaunchChoices } from './native-session-view-model.js';
import type { NativeSessionViewState } from './native-session-view-state.js';

const homeOf = (host: NativeSessionViewState, nodeId: string): string =>
  host.catalog?.executionNodes?.find((node) => node.executionNodeId === nodeId)?.homeDirectory ??
  '';

const launchKey = (host: NativeSessionViewState): string =>
  `${host.executionNodeId}\0${host.cwd}\0${host.customCwd}`;

/** Launches filled in before the fleet could name the remembered machine. */
const provisional = new WeakMap<NativeSessionViewState, string>();

/** A folder CLI Terminal put in the address: its machine name and `~` in this catalog's terms. */
export function adoptAddressedFolder(host: NativeSessionViewState): void {
  if (!host.customCwd) return;
  const nodeId = matchCatalogNode(resolveLaunchChoices(host), host.executionNodeId, launchNodeId);
  if (!nodeId) return;
  const { path } = expandCustomFolderPath(host.cwd, homeOf(host, nodeId));
  if (path && (nodeId !== host.executionNodeId || host.cwd.startsWith('~')))
    chooseCustomLaunch(host, nodeId, path);
}

/** Fills in where a new chat starts, once the catalog is there and nobody has chosen. */
export async function applyDefaultLaunch(host: NativeSessionViewState): Promise<void> {
  if (!host.catalog || host.busy || host.customCwd) return;
  if (host.cwd && provisional.get(host) !== launchKey(host)) return;
  const scope = host.storageScope;
  await operatorPrefs.sync();
  if (scope !== host.storageScope || !host.catalog || host.customCwd || host.busy) return;
  if (host.cwd && provisional.get(host) !== launchKey(host)) return;

  const memory = readLaunchMemory();
  // With a conversation open, the address names that conversation's machine, not a wanted one.
  const requested = host.selectedId ? '' : host.initialExecutionNodeId;
  const target = rememberedLaunch(
    memory,
    resolveLaunchChoices(host),
    host.catalog.executionNodes ?? [],
    requested,
    launchNodeId,
  );
  if (target?.choice.kind === 'custom')
    chooseCustomLaunch(host, target.choice.executionNodeId, target.cwd);
  else if (target) chooseLaunch(host, target.choice.key);
  else if (!host.cwd) {
    const choice = resolveDefaultLaunchChoice(host);
    if (choice) chooseLaunch(host, choice.key);
  }
  // Only the fleet tells which machine `local` is, so a miss before it loads is tried again.
  if (!target && (requested || memory.lastNodeId) && !getState().fleet)
    provisional.set(host, launchKey(host));
  else provisional.delete(host);
}

/** What the picker offers on a node: the folders, and the order, CLI Terminal shows there. */
export const recentLaunchFolders = (nodeId: string): RecentLaunchFolder[] =>
  launchFoldersFor(readLaunchMemory(), launchNodeId(nodeId));

/** On a state change: whether the fleet now tells which machine was remembered. */
export function retryDefaultLaunch(host: NativeSessionViewState): void {
  if (provisional.has(host) && getState().fleet) void applyDefaultLaunch(host);
}

/** Remembers a chat or flow started from this form. */
export function rememberNativeLaunch(
  host: NativeSessionViewState,
  { executionNodeId, cwd }: { executionNodeId: string; cwd: string },
): void {
  // `~` is home on every machine, and what CLI Terminal's home button starts in.
  const home = homeOf(host, executionNodeId);
  void rememberLaunch(executionNodeId, home && cwd === home ? '~' : cwd);
}

/** The same for a chat the form just created; a resumed or Co-Pilot chat picked no folder. */
export function rememberCreatedChat(
  host: NativeSessionViewState,
  session: NativeSessionInfo,
  cwd: string,
  resumed: boolean,
): void {
  if (resumed || host.ensureSession || host.fixture) return;
  rememberNativeLaunch(host, { executionNodeId: session.executionNodeId, cwd });
}
