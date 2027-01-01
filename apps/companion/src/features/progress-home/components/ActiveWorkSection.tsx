import React, { useState } from 'react';
import { Pressable, Text, View } from 'react-native';

import { runDisplayTitle } from '@farmslot/protocol';
import { leadSessionLabel } from '@farmslot/review-dispatch';

import { ObservableWorkStrip } from '../../workers/components/ObservableWorkStrip';
import type { ActiveWorkRow } from '../active-work-rows';
import { homeStyles as styles } from '../styles/progress-home.styles';

import { HomeButton } from './HomeButton';
import { HomeSection } from './HomeSection';

const SHOWN = 8;

function rowText(row: ActiveWorkRow): { title: string; detail: string; tag: string } {
  if (row.kind === 'run') {
    const { run } = row;
    return {
      title: runDisplayTitle(run, 120, 'summary').title,
      detail: [run.project, run.slotId].filter(Boolean).join(' · '),
      tag: run.steps.find(({ status }) => status === 'running')?.name ?? run.status,
    };
  }
  const name = leadSessionLabel(row.session);
  if (row.kind === 'session') {
    const queued = row.session.state === 'idle' && (row.session.queuedCount ?? 0) > 0;
    return { title: name, detail: '', tag: queued ? 'Message queued' : 'Turn running' };
  }
  const prs = row.session.workLinks?.prs.length ?? 0;
  return {
    title: row.work.title,
    detail: name,
    tag: prs ? `${prs} PR${prs === 1 ? '' : 's'}` : '',
  };
}

const ActiveWorkCard = React.memo(function ActiveWorkCard({
  row,
  onOpen,
}: {
  row: ActiveWorkRow;
  onOpen: (row: ActiveWorkRow) => void;
}) {
  const { title, detail, tag } = rowText(row);
  return (
    <Pressable
      testID={`home-work-${row.key}`}
      accessibilityRole="button"
      accessibilityHint={row.kind === 'work' ? 'Opens the Work Inspector' : undefined}
      style={styles.card}
      onPress={() => onOpen(row)}
    >
      <View style={styles.row}>
        <Text style={[styles.title, styles.grow]} numberOfLines={1}>
          {title}
        </Text>
        {tag ? <Text style={styles.muted}>{tag}</Text> : null}
      </View>
      {detail ? (
        <Text style={styles.muted} numberOfLines={1}>
          {detail}
        </Text>
      ) : null}
      {row.kind === 'work' ? <ObservableWorkStrip work={row.work} /> : null}
    </Pressable>
  );
});

export const ActiveWorkSection = React.memo(function ActiveWorkSection({
  rows,
  loaded,
  onOpen,
}: {
  rows: readonly ActiveWorkRow[];
  loaded: boolean;
  onOpen: (row: ActiveWorkRow) => void;
}) {
  const [all, setAll] = useState(false);
  const known = loaded || rows.length > 0;
  return (
    <HomeSection
      title="Active work"
      count={known ? rows.length : undefined}
      testID="home-active-work"
    >
      {(all ? rows : rows.slice(0, SHOWN)).map((row) => (
        <ActiveWorkCard key={row.key} row={row} onOpen={onOpen} />
      ))}
      {rows.length ? null : (
        <Text style={styles.muted}>{known ? 'Nothing is running.' : 'Reading work…'}</Text>
      )}
      {rows.length > SHOWN ? (
        <HomeButton
          testID="home-work-all"
          label={all ? 'Show fewer' : `Show all ${rows.length}`}
          tone="quiet"
          onPress={() => setAll((shown) => !shown)}
        />
      ) : null}
    </HomeSection>
  );
});
