export interface NativeNodeListDirParams {
  /** Omitted or `'local'` targets the gateway host; otherwise an execution node id. */
  executionNodeId?: string;
  /** Absolute or `~/...` directory path inside an authorized root; omitted defaults to the node's primary root. */
  path?: string;
}

export interface NativeNodeListDirEntry {
  name: string;
  path: string;
  directory: true;
}

export interface NativeNodeListDirResult {
  executionNodeId: string;
  /** Canonical realpath of the listed directory. */
  path: string;
  /** Canonical parent directory when still inside an authorized root, or null at a root boundary. */
  parentPath: string | null;
  /** Authorized directory roots available on this node for the caller. */
  allowedRoots: string[];
  /** Immediate child directories (hidden/dot directories excluded). */
  entries: NativeNodeListDirEntry[];
  truncated: boolean;
}
