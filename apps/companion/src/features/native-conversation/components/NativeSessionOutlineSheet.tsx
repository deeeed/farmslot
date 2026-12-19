// The open session's outline: bookmarks, words and chapters, each a way to jump into the chat.
import { useEffect, useReducer, useState } from 'react';
import { Pressable, Switch, Text, View } from 'react-native';

import type { NativeSessionOutlineResult } from '@farmslot/protocol';
import {
  NATIVE_BOOKMARK_KINDS,
  NATIVE_BOOKMARK_LABELS,
  type NativeHistoryWindowSummary,
  nativeTermKey,
} from '@farmslot/protocol/client-cache';
import { ChapterModelChoice } from '@farmslot/review-dispatch';

import { BottomSheet, BottomSheetScrollView } from '../../../components/BottomSheet';
import { ReviewDispatchPicker } from '../../review-dispatch/ReviewDispatchPicker';
import { nativeStyles } from '../styles/native-conversation.styles';
import {
  BOOKMARK_COLORS,
  outlineStyles as styles,
  WORD_SIZES,
} from '../styles/native-outline.styles';
import type { NativeSessionOutline } from '../use-native-session-outline';

/** Rows a list draws before the reader asks for the rest. */
const LIST_ROWS = 100;
const TABS = [
  ['bookmarks', 'Bookmarks'],
  ['words', 'Words'],
  ['chapters', 'Chapters'],
] as const;

export interface NativeSessionOutlineSheetProps {
  outline: NativeSessionOutline;
  history?: NativeHistoryWindowSummary;
  onJump: (sequence: number) => void;
  onLoadAll: () => void;
}

function Button({
  testID,
  label,
  disabled = false,
  onPress,
}: {
  testID: string;
  label: string;
  disabled?: boolean;
  onPress: () => void;
}) {
  return (
    <Pressable
      testID={testID}
      accessibilityRole="button"
      accessibilityState={{ disabled }}
      disabled={disabled}
      style={[styles.button, disabled && styles.off]}
      onPress={onPress}
    >
      <Text style={styles.text}>{label}</Text>
    </Pressable>
  );
}

interface EntryRow {
  sequence: number;
  label: string;
  color: string;
  detail?: string;
}

function EntryList({ rows, onJump }: { rows: EntryRow[]; onJump: (sequence: number) => void }) {
  const [all, setAll] = useState(false);
  const shown = all ? rows : rows.slice(-LIST_ROWS);
  return (
    <>
      {shown.length < rows.length ? (
        <Button
          testID="companion-outline-show-all"
          label={`Show ${rows.length - shown.length} earlier`}
          onPress={() => setAll(true)}
        />
      ) : null}
      {shown.map((row) => (
        <Pressable
          key={`${row.sequence}:${row.label}`}
          testID={`companion-outline-entry-${row.sequence}`}
          accessibilityRole="button"
          accessibilityHint="Shows this place in the conversation"
          style={[styles.entry, { borderLeftColor: row.color }]}
          onPress={() => onJump(row.sequence)}
        >
          <Text numberOfLines={2} style={styles.text}>
            {row.label}
          </Text>
          {row.detail ? <Text style={styles.muted}>{row.detail}</Text> : null}
        </Pressable>
      ))}
    </>
  );
}

function BookmarksTab({ outline, onJump }: NativeSessionOutlineSheetProps) {
  const { model, hiddenKinds, setHiddenKinds } = outline;
  const counts = model.bookmarkCounts();
  const bookmarks = model.visibleBookmarks(hiddenKinds);
  return (
    <>
      <View style={styles.chips}>
        {NATIVE_BOOKMARK_KINDS.filter((kind) => counts.get(kind)).map((kind) => {
          const hidden = hiddenKinds.includes(kind);
          return (
            <Pressable
              key={kind}
              testID={`companion-outline-kind-${kind}`}
              accessibilityRole="button"
              accessibilityState={{ selected: !hidden }}
              style={[styles.chip, { borderColor: BOOKMARK_COLORS[kind] }, hidden && styles.off]}
              onPress={() =>
                setHiddenKinds(
                  hidden ? hiddenKinds.filter((item) => item !== kind) : [...hiddenKinds, kind],
                )
              }
            >
              <Text style={styles.chipText}>
                {`${NATIVE_BOOKMARK_LABELS[kind]} ${counts.get(kind)}`}
              </Text>
            </Pressable>
          );
        })}
      </View>
      {bookmarks.length ? (
        <EntryList
          rows={bookmarks.map(({ sequence, label, kind }) => ({
            sequence,
            label,
            color: BOOKMARK_COLORS[kind],
          }))}
          onJump={onJump}
        />
      ) : (
        <Text style={styles.muted}>No bookmarks in the loaded history.</Text>
      )}
    </>
  );
}

function WordsTab({ outline, onJump }: NativeSessionOutlineSheetProps) {
  const { model, termKey, setTermKey } = outline;
  const term = model.selectedTerm(termKey);
  if (!model.terms.length) return <Text style={styles.muted}>Reading the loaded history…</Text>;
  return (
    <>
      <View style={styles.chips}>
        {model.terms.map((item) => {
          const key = nativeTermKey(item);
          const picked = key === termKey;
          return (
            <Pressable
              key={key}
              testID={`companion-outline-word-${item.text}`}
              accessibilityRole="button"
              accessibilityLabel={`${item.text}, used ${item.count} times`}
              accessibilityState={{ selected: picked }}
              style={[styles.word, picked && styles.wordOn]}
              onPress={() => setTermKey(picked ? '' : key)}
            >
              <Text
                style={[
                  styles.text,
                  item.kind !== 'keyword' && styles.identifier,
                  { fontSize: WORD_SIZES[item.size - 1], lineHeight: 28 },
                ]}
              >
                {item.text}
              </Text>
            </Pressable>
          );
        })}
      </View>
      {term ? (
        <>
          <Text style={styles.muted}>{`“${term.text}” in ${term.matches.length} turns`}</Text>
          <EntryList
            key={termKey}
            rows={term.matches.map((sequence) => ({
              sequence,
              label:
                model.bookmarks.find((bookmark) => bookmark.sequence === sequence)?.label ??
                `Event ${sequence}`,
              color: BOOKMARK_COLORS.prompt,
            }))}
            onJump={onJump}
          />
        </>
      ) : null}
    </>
  );
}

function ChapterModelSettings({
  model,
  titles,
}: {
  model: NativeSessionOutline['model'];
  titles: NativeSessionOutlineResult;
}) {
  const [choice] = useState(() => new ChapterModelChoice());
  const [, edited] = useReducer((count: number) => count + 1, 0);
  const own = titles.modelSource === 'session';
  const saved = own ? titles.model : null;
  const fallback = own ? null : titles.model;
  useEffect(() => {
    choice.show(saved, fallback);
    edited();
  }, [choice, saved, fallback]);
  return (
    <>
      <ReviewDispatchPicker
        testID="companion-outline-chapters-model"
        model={choice.picker}
        modelOnly
        review={false}
        discover={false}
        onChange={edited}
      />
      {choice.error ? <Text style={styles.error}>{choice.error}</Text> : null}
      <View style={styles.row}>
        <Button
          testID="companion-outline-chapters-save"
          label={choice.model ? 'Use this model' : 'Use my default'}
          disabled={Boolean(choice.error) || !choice.changed}
          onPress={() => void model.setModel(choice.model)}
        />
        <Button
          testID="companion-outline-chapters-refresh"
          label={titles.running ? 'Writing titles…' : 'Write titles now'}
          disabled={titles.running}
          onPress={() => void model.refreshTitles()}
        />
      </View>
    </>
  );
}

function ChapterSettings({ outline }: { outline: NativeSessionOutline }) {
  const { model, settingsError, setEnabled } = outline;
  const { titles, titlesError, titlesUnsupported } = model;
  if (!outline.titlesAvailable) return null;
  if (titlesUnsupported)
    return (
      <Text style={styles.muted}>Update the gateway to have a model title these chapters.</Text>
    );
  if (!titles)
    return (
      <Text style={titlesError ? styles.error : styles.muted}>
        {titlesError || (outline.connected ? 'Reading settings…' : 'Offline')}
      </Text>
    );
  const problem = settingsError || titlesError || titles.error;
  return (
    <>
      <View style={styles.row}>
        <Text style={[styles.text, styles.grow]}>Model-written titles</Text>
        <Switch
          testID="companion-outline-chapters-enabled"
          accessibilityLabel="Model-written titles"
          value={titles.enabled}
          onValueChange={setEnabled}
        />
      </View>
      <Text style={styles.muted}>
        {`${titles.enabled ? 'Your messages' : 'When on, your messages'}, the start and end of answers, and tool and file names go to ${titles.model}. Tool output never does.`}
      </Text>
      {titles.enabled ? <ChapterModelSettings model={model} titles={titles} /> : null}
      {problem ? <Text style={styles.error}>{problem}</Text> : null}
    </>
  );
}

function ChaptersTab(props: NativeSessionOutlineSheetProps) {
  const { chapters } = props.outline.model;
  return (
    <>
      <ChapterSettings outline={props.outline} />
      {chapters.length ? (
        <EntryList
          rows={chapters.map((chapter) => ({
            sequence: chapter.startSequence,
            label: chapter.title,
            color: chapter.source === 'model' ? BOOKMARK_COLORS.plan : BOOKMARK_COLORS.prompt,
            ...(chapter.turns > 1 ? { detail: `${chapter.turns} messages` } : {}),
          }))}
          onJump={props.onJump}
        />
      ) : (
        <Text style={styles.muted}>No chapters yet.</Text>
      )}
    </>
  );
}

const TAB_VIEWS = { bookmarks: BookmarksTab, words: WordsTab, chapters: ChaptersTab };

export function NativeSessionOutlineSheet(props: NativeSessionOutlineSheetProps) {
  const { outline, history, onLoadAll } = props;
  const { tab, setTab } = outline;
  if (tab === 'closed') return null;
  const close = () => setTab('closed');
  const Tab = TAB_VIEWS[tab];
  return (
    <BottomSheet
      presentation="modal"
      visible
      keyboardAvoiding
      onClose={close}
      testID="companion-session-outline"
      backdropTestID="companion-session-outline-backdrop"
      backdropAccessibilityLabel="Close session outline"
      sheetStyle={styles.sheet}
      header={
        <View style={nativeStyles.artifactsSheetHeader}>
          <Text style={nativeStyles.heading}>Session outline</Text>
          <Pressable
            testID="companion-session-outline-close"
            accessibilityRole="button"
            style={nativeStyles.compactAction}
            onPress={close}
          >
            <Text style={nativeStyles.compactActionText}>Close</Text>
          </Pressable>
        </View>
      }
    >
      <View style={styles.tabs}>
        {TABS.map(([id, label]) => (
          <Pressable
            key={id}
            testID={`companion-outline-tab-${id}`}
            accessibilityRole="button"
            accessibilityState={{ selected: tab === id }}
            style={[styles.tab, tab === id && styles.tabOn]}
            onPress={() => setTab(id)}
          >
            <Text style={styles.tabText}>{label}</Text>
          </Pressable>
        ))}
      </View>
      <BottomSheetScrollView contentContainerStyle={nativeStyles.artifactsSheetList}>
        {history?.windowed ? (
          <View style={styles.row}>
            <Text style={[styles.muted, styles.grow]}>Only loaded history is listed.</Text>
            <Button
              testID="companion-outline-load-all"
              label={history.loadingEarlier ? 'Loading…' : 'Load from the start'}
              disabled={history.loadingEarlier}
              onPress={onLoadAll}
            />
          </View>
        ) : null}
        <Tab {...props} />
      </BottomSheetScrollView>
    </BottomSheet>
  );
}
