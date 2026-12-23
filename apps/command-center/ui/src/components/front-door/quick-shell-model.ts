/** The node `> name` means: its exact name, or the only one that starts with it. */
export function pickShellNode(
  wanted: string,
  machines: readonly string[],
): { nodeId: string; problem?: undefined } | { nodeId?: undefined; problem: string } {
  const [first] = machines;
  if (!first) return { problem: 'No node is connected. Check Fleet Health.' };
  const name = wanted.trim().toLowerCase();
  if (!name) return { nodeId: first };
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
