import type { NodeTmuxPane } from '../rpc/tmux.js';

/** Experimental producer versions. Absent fields never imply observation support. */
export interface NodeObservationCapabilities {
  workers?: 1;
  files?: 1;
  fileAppends?: 1;
  workspace?: 1;
  /** The node answers `fs.readText` and `fs.isFile`. */
  textReads?: 1;
  /** The node answers `fs.readFiles`. */
  batchReads?: 1;
  /** The node handles native.account.observe through the shared runner registry. */
  runnerAccounts?: 1;
  /** The node answers `native.account.useReset` and reads reset details on request. */
  accountResets?: 1;
  /** The node answers `storage.watch.start` and reports volumes that go away or come back. */
  storage?: 1;
}

/** A watched path whose external volume is not mounted on the node. */
export interface NodeStorageLoss {
  /** The path as the gateway asked for it. */
  path: string;
  /** The volume's mount point, or `path` when it could not be resolved. */
  volume: string;
  error: string;
}

/** Every watched path that is unavailable now: the answer to `storage.watch.start`, and the `node.storage.changed` event. */
export interface NodeStorageReport {
  unavailable: NodeStorageLoss[];
}

export type NodeTmuxWorkerObservation =
  | { status: 'ready'; observedAt: number; panes: NodeTmuxPane[] }
  | { status: 'unavailable'; observedAt: number; error: { code: string; message: string } };

/** Marks cache reads at dispatch, independently of domain parameters and imperative commands. */
export interface ResourceReadContext {
  version: 1;
}
