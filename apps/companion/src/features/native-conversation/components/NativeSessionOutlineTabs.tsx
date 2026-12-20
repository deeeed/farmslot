// What the navigator lists: bookmarks, words and chapters, each a way to jump into the chat.
import { useEffect, useReducer, useState } from 'react';
import { Pressable, Switch, Text, View } from 'react-native';

import type { NativeSessionOutlineResult } from '@farmslot/protocol';
import {
  NATIVE_BOOKMARK_KINDS,
  NATIVE_BOOKMARK_LABELS,
  nativeTermKey,
} from '@farmslot/protocol/client-cache';
import { ChapterModelChoice } from '@farmslot/review-dispatch';

import { ReviewDispatchPicker } from '../../review-dispatch/ReviewDispatchPicker';
import { bookmarkDetail } from '../native-outline-scrubber';
import { outlineStyles as styles, WORD_SIZES } from '../styles/native-outline.styles';
import type { NativeSessionOutline } from '../use-native-session-outline';

/** Rows a list draws before the reader asks for the rest. */
const LIST_ROWS = 100;

export interface OutlineTabProps {
  outline: NativeSessionOutline;
  onJump: (sequence: number) => void;
}

export function OutlineButton({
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
  /** Read only for rows that draw: a long session lists far more than it shows. */
  detail?: () => string;
}

function EntryList({
  rows,
  labelLines = 2,
  onJump,
}: {
  rows: EntryRow[];
  labelLines?: number;
  onJump: (sequence: number) => void;
}) {
  const [all, setAll] = useState(false);
  const shown = all ? rows : rows.slice(-LIST_ROWS);
  return (
    <>
      {shown.length < rows.length ? (
        <OutlineButton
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
          style={styles.entry}
          onPress={() => onJump(row.sequence)}
        >
          <Text numberOfLines={labelLines} style={styles.text}>
            {row.label}
          </Text>
          {row.detail ? <Text style={styles.muted}>{row.detail()}</Text> : null}
        </Pressable>
      ))}
    </>
  );
}

/** Switches between the landmarks and the full list, where that offers more. */
function BookmarkScope({ outline }: { outline: NativeSessionOutline }) {
  const { model, tab, setTab } = outline;
  const { length: few } = model.curatedBookmarks;
  const { length: total } = model.bookmarks;
  if (!model.hasAllBookmarksView() && tab !== 'all') return null;
  const scopes = [
    ['bookmarks', `Highlights (${few})`],
    ['all', `All (${total})`],
  ] as const;
  return (
    <View style={styles.scopes}>
      {scopes.map(([id, label]) => (
        <Pressable
          key={id}
          testID={`companion-outline-scope-${id}`}
          accessibilityRole="button"
          accessibilityState={{ selected: tab === id }}
          hitSlop={6}
          style={[styles.scope, tab === id && styles.chipOn]}
          onPress={() => setTab(id)}
        >
          <Text style={[styles.chipText, tab !== id && styles.tabTextOff]}>{label}</Text>
        </Pressable>
      ))}
    </View>
  );
}

function BookmarksTab({ outline, onJump }: OutlineTabProps) {
  const { model, tab, hiddenKinds } = outline;
  const all = tab === 'all';
  const bookmarks = all ? model.visibleBookmarks(hiddenKinds) : model.curatedBookmarks;
  return (
    <>
      <BookmarkScope outline={outline} />
      {all ? <KindChips outline={outline} /> : null}
      {bookmarks.length ? (
        <EntryList
          key={tab}
          rows={bookmarks.map((bookmark) => ({
            sequence: bookmark.sequence,
            label: bookmark.label,
            detail: () => bookmarkDetail(bookmark),
          }))}
          labelLines={1}
          onJump={onJump}
        />
      ) : (
        <Text style={styles.muted}>No bookmarks in the loaded history.</Text>
      )}
    </>
  );
}

function KindChips({ outline }: { outline: NativeSessionOutline }) {
  const { model, hiddenKinds, setHiddenKinds } = outline;
  const counts = model.bookmarkCounts();
  return (
    <View style={styles.chips}>
      {NATIVE_BOOKMARK_KINDS.filter((kind) => counts.get(kind)).map((kind) => {
        const hidden = hiddenKinds.includes(kind);
        return (
          <Pressable
            key={kind}
            testID={`companion-outline-kind-${kind}`}
            accessibilityRole="button"
            accessibilityState={{ selected: !hidden }}
            style={[styles.chip, !hidden && styles.chipOn]}
            onPress={() =>
              setHiddenKinds(
                hidden ? hiddenKinds.filter((item) => item !== kind) : [...hiddenKinds, kind],
              )
            }
          >
            <Text style={[styles.chipText, hidden && styles.chipTextOff]}>
              {`${NATIVE_BOOKMARK_LABELS[kind]} ${counts.get(kind)}`}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}

function WordsTab({ outline, onJump }: OutlineTabProps) {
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
        <OutlineButton
          testID="companion-outline-chapters-save"
          label={choice.model ? 'Use this model' : 'Use my default'}
          disabled={Boolean(choice.error) || !choice.changed}
          onPress={() => void model.setModel(choice.model)}
        />
        <OutlineButton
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

function ChaptersTab(props: OutlineTabProps) {
  const { chapters } = props.outline.model;
  return (
    <>
      <ChapterSettings outline={props.outline} />
      {chapters.length ? (
        <EntryList
          rows={chapters.map((chapter) => ({
            sequence: chapter.startSequence,
            label: chapter.title,
            ...(chapter.turns > 1 ? { detail: () => `${chapter.turns} messages` } : {}),
          }))}
          onJump={props.onJump}
        />
      ) : (
        <Text style={styles.muted}>No chapters yet.</Text>
      )}
    </>
  );
}

const TAB_VIEWS = {
  bookmarks: BookmarksTab,
  all: BookmarksTab,
  words: WordsTab,
  chapters: ChaptersTab,
};

export function NativeSessionOutlineTab({
  tab,
  ...props
}: OutlineTabProps & { tab: keyof typeof TAB_VIEWS }) {
  const Tab = TAB_VIEWS[tab];
  return <Tab {...props} />;
}
