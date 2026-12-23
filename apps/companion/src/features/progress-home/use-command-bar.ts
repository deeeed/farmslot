import { type Href, useNavigation, useRouter } from 'expo-router';
import { useCallback, useMemo } from 'react';

import type { LeadMode, NativeSessionInfo } from '@farmslot/protocol';
import {
  type CommandIntent,
  commandIntent,
  type LeadSessions,
  leadView,
  mayBeTickets,
  ownedJiraKeys,
  projectForRef,
  type TicketRef,
  withoutTicket,
} from '@farmslot/review-dispatch';

import { useConfigurationProjects } from '../../hooks/useConfigurationProjects';

import { changeDraft, type CommandDraft, useCommandDraft, useCurrentFarm } from './command-draft';
import {
  captureWords,
  type HomeSheet,
  pickTickets,
  runSend,
  type SendTo,
  sendToStarted,
  sendWords,
} from './command-send';
import { keepOutcomes, useDispatchBatch } from './dispatch-batch';

/** Opens a screen unless the operator has left Home meanwhile; says whether it did. */
export function useArrive() {
  const router = useRouter();
  const navigation = useNavigation();
  return useCallback(
    (href: Href) => {
      if (!navigation.isFocused()) return false;
      router.push(href);
      return true;
    },
    [navigation, router],
  );
}

const idsOf = (intent: CommandIntent) => ('refs' in intent ? intent.refs.map((ref) => ref.id) : []);

function readIntent({ mode, text }: CommandDraft, owned: ReadonlySet<string>): CommandIntent {
  if (mode === 'chat') return commandIntent(text, owned);
  return text.trim() ? { kind: 'idea', text: text.trim() } : { kind: 'empty' };
}

/**
 * The command bar: plain words go to the lead, tickets open the dispatch sheet and `/idea` saves an
 * Idea. Nothing starts before the operator sends.
 */
export function useCommandBar({
  lead,
  sessions,
  awake,
  openSheet,
}: {
  lead: LeadMode;
  sessions: LeadSessions;
  awake: boolean;
  openSheet: (sheet: HomeSheet) => void;
}) {
  const farm = useCurrentFarm();
  const draft = useCommandDraft(farm);
  const batch = useDispatchBatch(farm);
  const arrive = useArrive();
  const { data, status } = useConfigurationProjects();
  const projectsKnown = status === 'ready';
  // A saved or failed list neither makes `TEAM-7` a ticket nor words: sending reads it anew.
  const owned = useMemo(
    () => ownedJiraKeys(projectsKnown && data ? data.projects : []),
    [data, projectsKnown],
  );
  const intent = useMemo(() => readIntent(draft, owned), [draft, owned]);
  const view = useMemo(() => leadView(lead, sessions, awake), [awake, lead, sessions]);
  const tickets =
    draft.picked ?? (intent.kind === 'dispatch' && !draft.asMessage ? intent.refs : undefined);
  const allDispatched = Boolean(
    tickets?.every((ref) => batch.outcomes[ref.id]?.runId) && !batch.busy,
  );
  const working = draft.busy || batch.busy;

  const type = (text: string) => {
    keepOutcomes(farm, idsOf(readIntent({ ...draft, text }, owned)));
    changeDraft(farm, {
      text,
      error: '',
      notice: undefined,
      picked: undefined,
      asMessage: draft.asMessage && text.trim() !== '',
    });
  };

  const to: SendTo = {
    farm,
    lead,
    sessions,
    tag: view.tag,
    projectsKnown,
    arrive,
    openSheet,
  };

  const submit = () => {
    if (working) return;
    // Picked, so a project list read again under the open sheet cannot empty it.
    if (tickets) pickTickets(to, tickets);
    else if (intent.kind === 'idea' && !intent.text) changeDraft(farm, { text: '', mode: 'idea' });
    else if (intent.kind === 'idea') void runSend(farm, () => captureWords(intent.text));
    else if (intent.kind !== 'empty') void runSend(farm, () => sendWords(to, draft.text.trim()));
  };

  /** Tickets named in a message, offered only when a project here owns them. */
  const offered = useMemo(
    () =>
      tickets || !('refs' in intent)
        ? []
        : intent.refs.filter(
            (ref) => ref.kind === 'pr' || projectForRef(ref, data?.projects ?? []),
          ),
    [data, intent, tickets],
  );

  return {
    state: {
      draft,
      intent,
      view,
      tickets: tickets ?? [],
      offered,
      allDispatched,
      working,
      /** `TEAM-7` waits for projects that are not known yet; the operator can say it is words. */
      undecided:
        !projectsKnown &&
        !tickets &&
        !draft.asMessage &&
        draft.mode === 'chat' &&
        mayBeTickets(draft.text),
    },
    actions: {
      type,
      submit,
      arrive,
      setMode: (mode: CommandDraft['mode']) => changeDraft(farm, { mode, error: '' }),
      sendAsMessage: () =>
        changeDraft(farm, { picked: undefined, asMessage: true, error: '', notice: undefined }),
      pick: (refs: readonly TicketRef[]) => pickTickets(to, refs),
      removeTicket: (id: string) => {
        // A list of tickets is edited itself; tickets picked out of a sentence leave its words alone.
        if (!draft.picked || (intent.kind === 'dispatch' && !draft.asMessage))
          return type(withoutTicket(intent, id));
        const left = draft.picked.filter((ref) => ref.id !== id);
        changeDraft(farm, { picked: left.length ? left : undefined });
      },
      /** The sheet closed. Tickets that all have a run are done with; others stay in the bar. */
      leaveDispatch: () => {
        if (allDispatched) type('');
        else changeDraft(farm, { picked: undefined });
      },
      /** The new chat exists; its opening message follows. */
      startedChat: (session: NativeSessionInfo, text: string) => {
        changeDraft(farm, { started: session, text });
        return runSend(farm, () => sendToStarted(to, session, text));
      },
      forgetStarted: () => changeDraft(farm, { started: undefined, error: '' }),
    },
  };
}

export type CommandBarModel = ReturnType<typeof useCommandBar>;
