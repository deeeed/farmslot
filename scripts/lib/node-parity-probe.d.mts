export interface NodeParityRequest {
  /** Pool `*_NODE_BIN` settings by name. */
  nodeBins: Record<string, string>;
  skillsDir?: string;
  /** The node's Farmslot install. */
  nodeRoot?: string;
  /** Report only the capture-helper the node service runs. */
  captureHelperOnly?: boolean;
}
export interface NodeParityFacts {
  runtimes: Record<string, { bin: string; version: string | null; yarnShim: boolean }>;
  litellmKey: string | null;
  modelsJson: string | null;
  tokens: Record<string, string | null>;
  skills: { sha: string; dirty: boolean } | null;
  captureHelper: string | null;
  claudeLoggedIn: boolean;
}
/** The helper the node service runs: its version, and the file it runs (a bare name as found on PATH). */
export interface NodeCaptureHelperFact {
  captureHelper: string | null;
  captureHelperPath: string | null;
}
export function main(
  request: NodeParityRequest & { captureHelperOnly: true },
): Promise<NodeCaptureHelperFact>;
export function main(request: NodeParityRequest): Promise<Omit<NodeParityFacts, 'captureHelper'>>;
