/** The pinned folder's height in Changes while its lower edge is dragged. */
export function pinnedFolderHeight(startHeight: number, startY: number, clientY: number): number {
  return Math.max(60, Math.min(500, startHeight + clientY - startY));
}
