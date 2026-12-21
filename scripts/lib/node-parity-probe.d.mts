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
export function main(
  request: NodeParityRequest & { captureHelperOnly: true },
): Promise<Pick<NodeParityFacts, 'captureHelper'>>;
export function main(request: NodeParityRequest): Promise<Omit<NodeParityFacts, 'captureHelper'>>;
