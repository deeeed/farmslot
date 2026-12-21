// Which tmux panes belong to a chat, and how each is named to tmux, to the gateway and to the agent.
import type {
  SessionTmuxLinkInput,
  SessionTmuxLinkView,
  TmuxWorkerRef,
  TmuxWorkerSummary,
} from '@farmslot/protocol';

/** The readable name of a pane, as shown. Its indexes can shift; commands use tmuxCommandTarget. */
export function tmuxPaneTarget({ session, window, pane, target }: TmuxWorkerRef): string {
  return window !== undefined && pane !== undefined ? `${session}:${window}.${pane}` : target;
}

/** What to pass after `-t`: the pane id never changes, so a later command cannot hit another pane. */
export function tmuxCommandTarget(ref: TmuxWorkerRef): string {
  return ref.paneId ?? tmuxPaneTarget(ref);
}

/**
 * What the chat's agent needs to work in the pane the operator is watching. The commands name the
 * pane by id: the agent runs them later, when window and pane indexes may have shifted.
 */
export function tmuxPaneChatMessage(ref: TmuxWorkerRef): string {
  const target = tmuxCommandTarget(ref);
  return [
    `I am watching tmux pane \`${tmuxPaneTarget(ref)}\` on ${ref.nodeId}. Run your commands there so I can follow:`,
    `- type: \`tmux send-keys -t '${target}' '<command>' Enter\``,
    `- read: \`tmux capture-pane -p -t '${target}'\``,
  ].join('\n');
}

/** A `%id` names the pane for its whole life, while window and pane indexes can shift. */
export function tmuxPaneLink(
  ref: TmuxWorkerRef,
  role: SessionTmuxLinkInput['role'],
): SessionTmuxLinkInput {
  const named = ref.paneId
    ? { pane: ref.paneId }
    : { window: ref.window, ...(ref.window === undefined ? {} : { pane: ref.pane }) };
  const label = tmuxPaneTarget(ref);
  return {
    executionNodeId: ref.nodeId,
    tmuxSession: ref.session,
    ...named,
    role,
    ...(label.length <= 80 ? { label } : {}),
  };
}

type PaneLink = Pick<
  SessionTmuxLinkView,
  'executionNodeId' | 'tmuxSession' | 'window' | 'pane' | 'label'
>;

function linkNames(link: PaneLink, ref: TmuxWorkerRef): boolean {
  return (
    ref.nodeId === link.executionNodeId &&
    ref.session === link.tmuxSession &&
    (link.window === undefined || ref.window === link.window) &&
    (link.pane === undefined || ref.pane === link.pane || ref.paneId === link.pane)
  );
}

/** The running pane a link names; a link to a whole session shows its first one. */
export function linkedPane(
  link: PaneLink,
  workers: readonly TmuxWorkerSummary[],
): TmuxWorkerSummary | undefined {
  return workers.find((worker) => !worker.dead && linkNames(link, worker.ref));
}

/** Running panes of the chat's machine that no link shows yet, those in its folder first. */
export function attachablePanes(
  workers: readonly TmuxWorkerSummary[],
  links: readonly PaneLink[],
  { nodeId, cwd, filter }: { nodeId: string; cwd: string; filter: string },
): TmuxWorkerSummary[] {
  const inside = (worker: TmuxWorkerSummary) =>
    Boolean(cwd) && (worker.cwd === cwd || Boolean(worker.cwd?.startsWith(`${cwd}/`)));
  // A link to a whole session shows one pane; its other panes can still be attached.
  const shown = new Set(links.map((link) => linkedPane(link, workers)));
  const words = filter.toLowerCase().split(/\s+/).filter(Boolean);
  return workers
    .filter((worker) => {
      if (worker.dead || worker.ref.nodeId !== nodeId) return false;
      if (shown.has(worker)) return false;
      const text = [tmuxPaneTarget(worker.ref), worker.command, worker.cwd, worker.title]
        .join(' ')
        .toLowerCase();
      return words.every((word) => text.includes(word));
    })
    .sort((a, b) => Number(inside(b)) - Number(inside(a)));
}
