export interface SkillsSnapshotNodeRequest {
  action: 'inspect' | 'publish' | 'discard';
  /** The node's farm cache root; `~` expands on the node. */
  cacheRoot: string;
  /** Bundle directory name under `<cacheRoot>/skills-overrides`. */
  name: string;
  bundleDigest: string;
  /** Run binding the bundle's receipt must carry. */
  digest: string;
  resolvedSha: string;
  slotRepo: string;
  /** Uploaded archive, at the path `inspect` returned. */
  archive?: string;
}
export type SkillsSnapshotNodeResult =
  | { state: 'valid'; checkoutPath: string }
  | { state: 'missing'; archive?: string };
export function bundleDigest(root: string): Promise<string>;
export function main(request: SkillsSnapshotNodeRequest): Promise<SkillsSnapshotNodeResult>;
