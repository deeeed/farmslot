import React, { useRef } from 'react';
import {
  type LayoutChangeEvent,
  Pressable,
  Text,
  type TextInputInstance,
  View,
} from 'react-native';

import { leadSessionLabel } from '@farmslot/review-dispatch';

import { VoiceTextInput } from '../../../components/VoiceTextInput';
import { homeStyles as styles } from '../styles/progress-home.styles';
import type { CommandBarModel } from '../use-command-bar';

import { HomeButton } from './HomeButton';

type BarState = CommandBarModel['state'];

const countLabel = (count: number) => `${count} ticket${count === 1 ? '' : 's'}`;

function submitLabel({ draft, intent, tickets, view }: BarState): string {
  if (draft.busy) return 'Working…';
  if (tickets.length) return `Dispatch ${tickets.length}`;
  if (draft.mode === 'idea' || intent.kind === 'idea') return 'Capture';
  return draft.started ? 'Send' : view.submit;
}

function hint({ draft, intent, tickets, view }: BarState): string {
  if (draft.mode === 'idea' || intent.kind === 'idea')
    return 'Saved as Captured. No session starts.';
  if (tickets.length) return 'Each ticket gets its own run.';
  if (draft.started) return `Your message goes to ${leadSessionLabel(draft.started)}`;
  return view.route;
}

function BarMessages({ state, actions }: CommandBarModel) {
  const { error, notice, started, busy } = state.draft;
  return (
    <>
      {error ? (
        <Text testID="home-bar-error" accessibilityRole="alert" style={styles.error}>
          {error}
        </Text>
      ) : null}
      {notice ? (
        <View testID="home-bar-notice" style={styles.row}>
          <Text accessibilityRole="alert" style={[styles.notice, styles.grow]} numberOfLines={2}>
            {notice.text}
          </Text>
          <HomeButton
            testID="home-bar-notice-open"
            label={notice.link}
            tone="quiet"
            onPress={() => actions.arrive(notice.href)}
          />
        </View>
      ) : null}
      {started ? (
        <HomeButton
          testID="home-bar-other-chat"
          label="Send it elsewhere instead"
          tone="quiet"
          disabled={busy}
          onPress={actions.forgetStarted}
        />
      ) : null}
    </>
  );
}

/** Message the lead, paste tickets or capture an Idea. */
export function CommandBar({
  state,
  actions,
  onLayout,
  onOpenLead,
}: CommandBarModel & { onLayout: (event: LayoutChangeEvent) => void; onOpenLead: () => void }) {
  const input = useRef<TextInputInstance>(null);
  const { draft, intent, offered, view, working, undecided } = state;
  const idea = draft.mode === 'idea';
  return (
    <View testID="home-command-bar" style={styles.dock} onLayout={onLayout}>
      <BarMessages state={state} actions={actions} />
      <View style={styles.row}>
        <VoiceTextInput
          voiceField="home-bar"
          containerStyle={styles.grow}
          ref={input}
          testID="home-bar-input"
          accessibilityLabel={idea ? 'Idea' : 'Command bar'}
          style={styles.input}
          multiline
          value={draft.text}
          editable={!working}
          placeholder={
            idea
              ? 'Describe the idea. The first line is its title.'
              : `${view.prompt}, /idea, or Jira keys`
          }
          onChangeText={actions.type}
        />
        <HomeButton
          testID="home-bar-submit"
          label={submitLabel(state)}
          tone="primary"
          disabled={working || intent.kind === 'empty'}
          onPress={actions.submit}
        />
      </View>
      <View style={styles.row}>
        <Pressable
          testID="home-bar-idea"
          accessibilityRole="button"
          accessibilityLabel="Capture an idea"
          accessibilityState={{ selected: idea, disabled: working }}
          disabled={working}
          hitSlop={8}
          style={[styles.pill, idea && styles.pillSelected]}
          onPress={() => {
            actions.setMode(idea ? 'chat' : 'idea');
            input.current?.focus();
          }}
        >
          <Text style={styles.pillText}>/idea</Text>
        </Pressable>
        {offered.length ? (
          <Pressable
            testID="home-bar-offer-dispatch"
            accessibilityRole="button"
            disabled={working}
            hitSlop={8}
            style={styles.pill}
            onPress={() => actions.pick(offered)}
          >
            <Text style={styles.pillText}>
              Dispatch {offered.length === 1 ? offered[0]?.id : countLabel(offered.length)}
            </Text>
          </Pressable>
        ) : undecided ? (
          <Pressable
            testID="home-bar-as-message"
            accessibilityRole="button"
            disabled={working}
            hitSlop={8}
            style={styles.pill}
            onPress={actions.sendAsMessage}
          >
            <Text style={styles.pillText}>Treat as a message</Text>
          </Pressable>
        ) : null}
        <Pressable
          testID="home-bar-lead"
          accessibilityRole="button"
          accessibilityHint="Chooses who gets your messages"
          hitSlop={8}
          style={styles.grow}
          onPress={onOpenLead}
        >
          <Text style={styles.muted} numberOfLines={1}>
            {hint(state)}
          </Text>
        </Pressable>
      </View>
    </View>
  );
}
