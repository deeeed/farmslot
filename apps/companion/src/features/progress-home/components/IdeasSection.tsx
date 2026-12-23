import { type Href } from 'expo-router';
import React, { useState } from 'react';
import { Pressable, Text, View } from 'react-native';

import {
  isConcreteRoadmapProject,
  type RoadmapItem,
  type RoadmapListResult,
} from '@farmslot/protocol';
import {
  IDEA_STAGE_LABELS,
  IDEA_STAGES,
  ideasByStage,
  ideasInProjects,
  type IdeaStage,
} from '@farmslot/review-dispatch';

import { getResourceCache } from '../../../lib/resource-cache';
import { roadmapPlanningQuery } from '../../planning/planning-resources';
import { messageOf } from '../home-connection';
import { promoteIdea, refineIdea } from '../idea-actions';
import { homeStyles as styles } from '../styles/progress-home.styles';

import { HomeButton } from './HomeButton';
import { HomeSection } from './HomeSection';

const SHOWN_PER_STAGE = 4;

const ACTIONS: Readonly<Record<IdeaStage, { label: string; busy: string }>> = {
  captured: { label: 'Refine in chat', busy: 'Opening chat…' },
  refining: { label: 'Continue in chat', busy: 'Opening chat…' },
  ready: { label: 'Promote to dispatch', busy: 'Promoting…' },
  dispatched: { label: 'Open queue', busy: 'Open queue' },
};

/** The operator went elsewhere while a chat started: the way there is offered, not taken. */
export type Arrive = (href: Href) => boolean;

function useIdeaActions(list: RoadmapListResult | undefined, arrive: Arrive) {
  const [busy, setBusy] = useState('');
  const [failure, setFailure] = useState<{ id: string; text: string }>();
  const [notice, setNotice] = useState('');
  const act = async (stage: IdeaStage, item: RoadmapItem) => {
    if (busy) return;
    if (stage === 'dispatched') {
      arrive('/dispatch-queue');
      return;
    }
    setBusy(item.id);
    setFailure(undefined);
    setNotice('');
    try {
      if (stage === 'ready') {
        const { backlogItems } = await promoteIdea(item, list);
        const count = backlogItems.length;
        setNotice(
          `“${item.title}” is on the dispatch queue as ${count} spec${count === 1 ? '' : 's'}.`,
        );
      } else {
        const href = await refineIdea(item, list);
        if (href && !arrive(href)) setNotice(`The chat for “${item.title}” is ready.`);
      }
    } catch (error) {
      setFailure({ id: item.id, text: messageOf(error) });
    } finally {
      setBusy('');
      void getResourceCache()?.retry(roadmapPlanningQuery);
    }
  };
  return { busy, failure, notice, act };
}

function IdeaCard({
  item,
  stage,
  busy,
  disabled,
  failure,
  onAct,
  onOpen,
}: {
  item: RoadmapItem;
  stage: IdeaStage;
  busy: boolean;
  disabled: boolean;
  failure?: string;
  onAct: () => void;
  onOpen: () => void;
}) {
  const project = item.targetProjects?.length ? item.targetProjects.join(', ') : item.project;
  const { label, busy: busyLabel } = ACTIONS[stage];
  return (
    <View testID={`home-idea-${item.id}`} style={styles.card}>
      <Pressable
        testID={`home-idea-open-${item.id}`}
        accessibilityRole="button"
        accessibilityHint="Opens the idea"
        hitSlop={6}
        onPress={onOpen}
      >
        <Text style={styles.title}>{item.title}</Text>
      </Pressable>
      <View style={styles.row}>
        <Text style={[styles.muted, styles.grow]} numberOfLines={1}>
          {isConcreteRoadmapProject(project) ? project : 'No project'}
        </Text>
        <HomeButton
          testID={`home-idea-act-${item.id}`}
          label={busy ? busyLabel : label}
          tone={stage === 'ready' ? 'primary' : 'plain'}
          disabled={disabled}
          onPress={onAct}
        />
      </View>
      {failure ? (
        <Text accessibilityRole="alert" style={styles.error}>
          {failure}
        </Text>
      ) : null}
    </View>
  );
}

/** The Ideas queue: Captured, Refining, Ready, Dispatched, kept by the roadmap store. */
export const IdeasSection = React.memo(function IdeasSection({
  list,
  projects,
  actable,
  arrive,
}: {
  list: RoadmapListResult | undefined;
  projects: readonly string[];
  actable: boolean;
  arrive: Arrive;
}) {
  const { busy, failure, notice, act } = useIdeaActions(list, arrive);
  const stages = ideasByStage(ideasInProjects(list?.items ?? [], projects));
  const total = IDEA_STAGES.reduce((sum, stage) => sum + stages[stage].length, 0);
  return (
    <HomeSection title="Ideas" count={list ? total : undefined} testID="home-ideas">
      {notice ? (
        <Text accessibilityRole="alert" style={styles.notice}>
          {notice}
        </Text>
      ) : null}
      {total ? null : (
        <Text style={styles.muted}>
          {list ? 'No ideas yet. Type /idea below to capture one.' : 'Reading ideas…'}
        </Text>
      )}
      {IDEA_STAGES.filter((stage) => stages[stage].length).map((stage) => (
        <View key={stage} testID={`home-idea-stage-${stage}`} style={styles.stack}>
          <Text style={styles.stageTitle}>
            {IDEA_STAGE_LABELS[stage]} · {stages[stage].length}
          </Text>
          {stages[stage].slice(0, SHOWN_PER_STAGE).map((item) => (
            <IdeaCard
              key={item.id}
              item={item}
              stage={stage}
              busy={busy === item.id}
              disabled={stage !== 'dispatched' && (Boolean(busy) || !actable)}
              failure={failure?.id === item.id ? failure.text : undefined}
              onAct={() => void act(stage, item)}
              onOpen={() => arrive({ pathname: '/roadmap/[id]', params: { id: item.id } })}
            />
          ))}
          {stages[stage].length > SHOWN_PER_STAGE ? (
            <HomeButton
              testID={`home-idea-more-${stage}`}
              label={`${stages[stage].length - SHOWN_PER_STAGE} more in Ideas`}
              tone="quiet"
              onPress={() => arrive('/(tabs)/roadmap')}
            />
          ) : null}
        </View>
      ))}
    </HomeSection>
  );
});
