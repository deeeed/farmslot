// What a tmux pane's command and title say, read the same way by the gateway and every client.

const SHELL_COMMANDS: ReadonlySet<string> = new Set(['bash', 'dash', 'fish', 'ksh', 'sh', 'zsh']);

/** tmux reports a login shell as `-zsh`; a full path can also show up. */
export function isTmuxShellCommand(command: string | undefined): boolean {
  const name = command?.trim().replace(/^-/, '').split('/').pop()?.toLowerCase();
  return Boolean(name && SHELL_COMMANDS.has(name));
}

const GENERIC_TITLES: ReadonlySet<string> = new Set([
  ...SHELL_COMMANDS,
  'ad-hoc',
  'ad hoc',
  'ad-hoc codex',
  'ad hoc codex',
  'tmux',
]);

/** The pane title, unless it only repeats the node, session, folder or shell name. */
export function meaningfulTmuxPaneTitle(
  title: string | undefined,
  context: { cwd?: string; nodeId: string; session: string },
): string | null {
  const trimmed = title?.trim();
  if (!trimmed) return null;
  const cwdBase = context.cwd?.split('/').filter(Boolean).pop();
  const repeats = [
    context.nodeId,
    `${context.nodeId}.local`, // tmux titles a pane with the hostname until a program sets one.
    context.session,
    cwdBase,
  ].some((name) => name?.toLowerCase() === trimmed.toLowerCase());
  return repeats || isTmuxShellCommand(trimmed) || GENERIC_TITLES.has(trimmed.toLowerCase())
    ? null
    : trimmed;
}
