import React, { lazy, Suspense } from 'react';
import { KeyboardAvoidingView, Platform, Pressable, Text, View } from 'react-native';
import Animated from 'react-native-reanimated';

import { CollapsibleHeaderBar, CollapsibleLargeTitle } from '../../components/CollapsibleHeader';
import { HeaderFilterButton } from '../../components/HeaderFilterButton';
import { ResourceReadStatus } from '../../components/ResourceReadStatus';
import { useCollapsibleHeaderScroll } from '../../components/use-collapsible-header-scroll';
import { useShownMarker } from '../../hooks/useShownMarker';
import { PendingDispatchBanner } from '../planning/PendingDispatchBanner';
import { useQuickActionComposerInset } from '../quick-actions/use-quick-action-composer-inset';

import { ActiveWorkSection } from './components/ActiveWorkSection';
import { CommandBar } from './components/CommandBar';
import { DispatchSheet } from './components/DispatchSheet';
import { FleetHealthSheet } from './components/FleetHealthSheet';
import { FleetPill } from './components/FleetPill';
import { IdeasSection } from './components/IdeasSection';
import { LeadModeSheet } from './components/LeadModeSheet';
import { NeedsCallSection } from './components/NeedsCallSection';
import { NewChatSheet } from './components/NewChatSheet';
import { homeStyles as styles } from './styles/progress-home.styles';
import { useProgressHomeController } from './use-progress-home-controller';

// Loaded with the first unit opened, as in a chat.
const NativeWorkInspectorSheet = lazy(() =>
  import('../native-conversation/components/NativeWorkInspectorSheet').then((module) => ({
    default: module.NativeWorkInspectorSheet,
  })),
);

type Home = ReturnType<typeof useProgressHomeController>;

/** A sheet stays mounted while closed, so it can slide out and keep what was chosen in it. */
function HomeSheets({ home }: { home: Home }) {
  const { state, actions, inspector, bar } = home;
  const { session, tab } = inspector;
  const work = session?.observableWork;
  const closeDispatch = () => {
    actions.closeSheet('dispatch');
    bar.actions.leaveDispatch();
  };
  return (
    <>
      <FleetHealthSheet
        visible={state.sheet === 'fleet'}
        onClose={() => actions.closeSheet('fleet')}
        onOpenHealth={() => {
          actions.closeSheet('fleet');
          actions.arrive('/fleet-health');
        }}
      />
      <LeadModeSheet
        visible={state.sheet === 'lead'}
        lead={state.lead}
        sessions={state.sessionsByKey}
        onClose={() => actions.closeSheet('lead')}
      />
      <DispatchSheet
        visible={state.sheet === 'dispatch'}
        tickets={bar.state.tickets}
        onClose={closeDispatch}
        onRemove={bar.actions.removeTicket}
        onAsMessage={() => {
          actions.closeSheet('dispatch');
          bar.actions.sendAsMessage();
        }}
        onOpenRun={(runId) => {
          closeDispatch();
          actions.arrive({ pathname: '/run/[id]', params: { id: runId } });
        }}
      />
      <NewChatSheet
        visible={state.sheet === 'new-chat'}
        text={bar.state.draft.text}
        onClose={() => actions.closeSheet('new-chat')}
        onStarted={(started, text) => void bar.actions.startedChat(started, text)}
      />
      {session && work ? (
        <Suspense fallback={null}>
          <NativeWorkInspectorSheet
            session={session}
            work={work}
            visible={inspector.open}
            tab={tab}
            onTab={inspector.setTab}
            onClose={inspector.close}
            onOpenChat={() => actions.openChat(session)}
          />
        </Suspense>
      ) : null}
    </>
  );
}

/**
 * Progress Home: what waits on a person, the work in progress, the Ideas queue and the command bar.
 * It only reads. No agent session starts until the operator sends or presses something.
 */
export function ProgressHomeScreen() {
  useShownMarker('companion-screen-home');
  const home = useProgressHomeController();
  const { state, actions, bar } = home;
  const { reads } = state;
  const scroll = useCollapsibleHeaderScroll();
  const onDockLayout = useQuickActionComposerInset(true);
  return (
    <KeyboardAvoidingView
      testID="companion-screen-home"
      style={styles.page}
      behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
    >
      <CollapsibleHeaderBar
        title="Home"
        scrollY={scroll.scrollY}
        rightSlot={
          <>
            <FleetPill onPress={() => actions.openSheet('fleet')} />
            <HeaderFilterButton compact />
          </>
        }
      />
      <ResourceReadStatus
        collapseWhenIdle
        observations={[
          { observation: reads.decisions, label: 'decisions' },
          { observation: reads.runs, label: 'runs' },
          { observation: reads.sessions, label: 'chats' },
          { observation: reads.ideas, label: 'ideas' },
          { observation: reads.queue, label: 'dispatch queue' },
        ]}
        onRetry={() => void reads.retry()}
      />
      <Animated.ScrollView
        style={styles.page}
        onScroll={scroll.scrollHandler}
        onContentSizeChange={scroll.onContentSizeChange}
        onLayout={scroll.onLayout}
        scrollEventThrottle={16}
        keyboardDismissMode="on-drag"
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={styles.content}
      >
        <CollapsibleLargeTitle
          title="Progress Home"
          subtitle="Nothing starts until you send it"
          scrollY={scroll.scrollY}
          rightSlot={
            <Pressable
              testID="home-lead-pill"
              accessibilityRole="button"
              accessibilityLabel={`Lead Mode: ${bar.state.view.tag}`}
              accessibilityHint="Chooses who gets your messages"
              hitSlop={8}
              style={styles.pill}
              onPress={() => actions.openSheet('lead')}
            >
              <Text style={styles.pillText} numberOfLines={1}>
                {bar.state.view.tag}
              </Text>
            </Pressable>
          }
        />
        <NeedsCallSection
          items={state.calls}
          loaded={state.callsLoaded}
          onOpen={actions.openCall}
          onOpenAll={actions.openInbox}
        />
        <PendingDispatchBanner />
        <ActiveWorkSection rows={state.work} loaded={state.workLoaded} onOpen={actions.openWork} />
        <IdeasSection
          list={state.ideas}
          projects={state.projects}
          actable={state.canEditIdeas}
          arrive={actions.arrive}
        />
        <View
          testID="companion-screen-home-end"
          accessible
          collapsable={false}
          accessibilityLabel="End of Home"
          style={styles.endMarker}
        />
      </Animated.ScrollView>
      <CommandBar {...bar} onLayout={onDockLayout} onOpenLead={() => actions.openSheet('lead')} />
      <HomeSheets home={home} />
    </KeyboardAvoidingView>
  );
}
