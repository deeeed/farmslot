import type { LaunchMemory } from '@farmslot/protocol';

/** Home on whichever machine the shell starts. */
export const HOME = '~';
/** Folders offered as buttons, one per number key. */
export const FOLDER_CHOICES = 3;

/**
 * The node `> name` means: its exact name, or the only one that starts with it. Without a name,
 * the last one launched on while it is connected, else the first.
 */
export function pickShellNode(
  wanted: string,
  machines: readonly string[],
  last = '',
): { nodeId: string; problem?: undefined } | { nodeId?: undefined; problem: string } {
  const [first] = machines;
  if (!first) return { problem: 'No node is connected. Check Fleet Health.' };
  const name = wanted.trim().toLowerCase();
  if (!name) return { nodeId: machines.includes(last) ? last : first };
  const exact = machines.find((machine) => machine.toLowerCase() === name);
  if (exact) return { nodeId: exact };
  const matches = machines.filter((machine) => machine.toLowerCase().startsWith(name));
  const [only] = matches;
  if (only && matches.length === 1) return { nodeId: only };
  return {
    problem: matches.length
      ? `${matches.join(' and ')} start with “${wanted}”. Choose a node.`
      : `No connected node is named “${wanted}”. Choose a node.`,
  };
}

/** The last folders launched in on `nodeId`, newest first, then home while there is room. */
export function shellFolders(memory: LaunchMemory, nodeId: string): string[] {
  const own = memory.recentFolders.filter((folder) => folder.nodeId === nodeId);
  const paths = own.map((folder) => folder.path).slice(0, FOLDER_CHOICES);
  return paths.length < FOLDER_CHOICES && !paths.includes(HOME) ? [...paths, HOME] : paths;
}

export type ShellKey = { choose: 'node' | 'folder'; value: string };

/** What a plain key picks in the launcher: a number or up and down a folder, left and right a node. */
export function shellKeyChoice(
  key: string,
  nodes: { all: readonly string[]; chosen: string },
  folders: { all: readonly string[]; chosen: string },
): ShellKey | undefined {
  const step = ({ all, chosen }: typeof nodes, by: 1 | -1) => {
    const at = all.indexOf(chosen);
    return at < 0 ? all.at(by > 0 ? 0 : -1) : all[(at + by + all.length) % all.length];
  };
  const picked = (choose: ShellKey['choose'], value: string | undefined) =>
    value === undefined ? undefined : { choose, value };
  switch (key) {
    case 'ArrowLeft':
      return picked('node', step(nodes, -1));
    case 'ArrowRight':
      return picked('node', step(nodes, 1));
    case 'ArrowUp':
      return picked('folder', step(folders, -1));
    case 'ArrowDown':
      return picked('folder', step(folders, 1));
    default:
      return /^[1-9]$/.test(key) ? picked('folder', folders.all[Number(key) - 1]) : undefined;
  }
}
