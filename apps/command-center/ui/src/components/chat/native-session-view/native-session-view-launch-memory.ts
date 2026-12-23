// New Chat's half of the launch memory it shares with CLI Terminal.
import {
  launchFoldersFor,
  type NativeSessionInfo,
  type RecentLaunchFolder,
} from '@farmslot/protocol';
import type { NativeLaunchChoice } from '@farmslot/review-dispatch';

import { getState } from '../../../state.js';
import { launchNodeId, readLaunchMemory, rememberLaunch } from '../../../utils/launch-memory.js';
import { operatorPrefs } from '../../../utils/operator-prefs.js';
import { matchCatalogNode, rememberedLaunch } from '../native-launch-folders.js';
import { expandCustomFolderPath } from '../native-workspace-picker-model.js';

import {
  chooseCustomLaunch,
  chooseLaunch,
  filledLaunches,
} from './native-session-view-launch-effects.js';
import { resolveLaunchChoices } from './native-session-view-model.js';
import type { NativeSessionViewState } from './native-session-view-state.js';

const homeOf = (host: NativeSessionViewState, nodeId: string): string =>
  host.catalog?.executionNodes?.find((node) => node.executionNodeId === nodeId)?.homeDirectory ??
  '';

const launchKey = (host: NativeSessionViewState): string =>
  `${host.executionNodeId}\0${host.cwd}\0${host.customCwd}`;

/** The folder an address named, until its machine is found; empty once nothing is left to do. */
const addressed = new WeakMap<NativeSessionViewState, string>();
/** Views whose machine may be this gateway's own, which only the loaded fleet can name. */
const awaitingFleet = new WeakSet<NativeSessionViewState>();

/** A folder CLI Terminal put in the address: its machine name and `~` in this catalog's terms. */
function adoptAddressedFolder(host: NativeSessionViewState): void {
  const key = launchKey(host);
  if (!addressed.has(host)) addressed.set(host, host.customCwd ? key : '');
  if (addressed.get(host) !== key) return;
  const nodeId = matchCatalogNode(resolveLaunchChoices(host), host.executionNodeId, launchNodeId);
  if (!nodeId) {
    if (!getState().fleet) awaitingFleet.add(host);
    return;
  }
  addressed.set(host, '');
  const { path } = expandCustomFolderPath(host.cwd, homeOf(host, nodeId));
  if (path && (nodeId !== host.executionNodeId || path !== host.cwd))
    chooseCustomLaunch(host, nodeId, path);
}

/** Whether the launch target is still this view's to fill in. */
function fillable(host: NativeSessionViewState): boolean {
  if (!host.isConnected || !host.catalog || host.busy) return false;
  const last = filledLaunches.get(host);
  if (last && last.key === launchKey(host)) return !last.settled;
  return !host.cwd && !host.customCwd;
}

function applyLaunch(host: NativeSessionViewState, choice: NativeLaunchChoice, cwd: string): void {
  if (choice.kind === 'custom') chooseCustomLaunch(host, choice.executionNodeId, cwd);
  else chooseLaunch(host, choice.key);
}

async function fillDefaultLaunch(host: NativeSessionViewState): Promise<void> {
  if (!fillable(host)) return;
  const scope = host.storageScope;
  await operatorPrefs.sync();
  if (scope !== host.storageScope || !fillable(host) || !host.catalog) return;

  const memory = readLaunchMemory();
  // With a conversation open, the address names that conversation's machine, not a wanted one.
  const requested =
    filledLaunches.get(host)?.requested ?? (host.selectedId ? '' : host.initialExecutionNodeId);
  const choices = resolveLaunchChoices(host);
  const nodes = host.catalog.executionNodes ?? [];
  const target = rememberedLaunch(memory, choices, nodes, requested, launchNodeId);
  const choice =
    target?.choice ??
    (requested ? undefined : choices.find((candidate) => !candidate.unavailableReason));
  // Choosing ends the last fill, so it is kept again below.
  if (choice) applyLaunch(host, choice, target?.cwd ?? choice.cwd);

  const unnamed = !target && Boolean(requested || memory.lastNodeId) && !getState().fleet;
  if (unnamed) awaitingFleet.add(host);
  filledLaunches.set(host, {
    key: launchKey(host),
    requested,
    settled: Boolean(choice) && host.catalogCurrent && !unnamed,
  });
}

/** On each catalog: puts the address in its terms, or fills in where a new chat starts. */
export async function settleLaunch(host: NativeSessionViewState): Promise<void> {
  if (!host.catalog) return;
  adoptAddressedFolder(host);
  await fillDefaultLaunch(host);
}

/** On a state change: the fleet may now name the machine an earlier try did not find. */
export function retryUnnamedLaunch(host: NativeSessionViewState): void {
  if (!awaitingFleet.has(host) || !getState().fleet) return;
  awaitingFleet.delete(host);
  void settleLaunch(host);
}

/** A node button: starts there in the folder last used on it, else in the node's first choice. */
export function chooseLaunchNode(host: NativeSessionViewState, nodeId: string): void {
  if (nodeId === host.executionNodeId && host.cwd) {
    // Already there: the folder stays, and is now this person's choice.
    filledLaunches.delete(host);
    host.syncLaunchUrl();
    return;
  }
  const target = rememberedLaunch(
    readLaunchMemory(),
    resolveLaunchChoices(host),
    host.catalog?.executionNodes ?? [],
    nodeId,
    launchNodeId,
  );
  if (target) applyLaunch(host, target.choice, target.cwd);
}

/** Someone else signed in: a target filled in for the last person is not theirs. */
export function dropFilledLaunch(host: NativeSessionViewState): void {
  const last = filledLaunches.get(host);
  filledLaunches.delete(host);
  if (!last || last.key !== launchKey(host)) return;
  host.cwd = '';
  host.customCwd = false;
  host.executionNodeId = 'local';
  filledLaunches.set(host, { key: launchKey(host), requested: '', settled: false });
  host.syncLaunchUrl();
}

/** What the picker offers on a node: the folders, and the order, CLI Terminal shows there. */
export const recentLaunchFolders = (nodeId: string): RecentLaunchFolder[] =>
  launchFoldersFor(readLaunchMemory(), launchNodeId(nodeId));

function remember(host: NativeSessionViewState, executionNodeId: string, cwd: string): void {
  // `~` is home on every machine, and what CLI Terminal's home button starts in.
  const home = homeOf(host, executionNodeId);
  void rememberLaunch(executionNodeId, home && cwd === home ? '~' : cwd);
}

/** Remembers a flow by the slot it runs on: the picker may show another one by now. */
export function rememberFlowLaunch(host: NativeSessionViewState, slotId: string): void {
  const choice = resolveLaunchChoices(host).find((candidate) => candidate.slotId === slotId);
  if (choice) remember(host, choice.executionNodeId, choice.cwd);
}

/** Remembers a chat the form created; a resumed or Co-Pilot chat picked no folder. */
export function rememberCreatedChat(
  host: NativeSessionViewState,
  session: NativeSessionInfo,
  cwd: string,
  resumed: boolean,
): void {
  if (resumed || host.ensureSession || host.fixture) return;
  remember(host, session.executionNodeId, cwd);
}
