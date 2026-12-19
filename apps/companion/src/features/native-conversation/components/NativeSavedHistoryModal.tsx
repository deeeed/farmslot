import { useMemo, useState } from 'react';
import { FlatList, Modal, Pressable, ScrollView, Text, TextInput, View } from 'react-native';

import {
  applySavedOutputPage,
  filterSavedOutput,
  isSavedOutputError,
  nativeCommandText,
  type NativeConversationState,
  type NativeTimelineEntry,
  SAVED_OUTPUT_FILTERS,
  type SavedOutputFilter,
  savedOutputNextAfter,
  savedOutputPreviousAfter,
  savedOutputRawTool,
  savedOutputTimeline,
  savedOutputToolState,
  type SavedOutputWindow,
} from '@farmslot/protocol/client-cache';

import { colors } from '../../../lib/theme';
import { nativeStyles } from '../styles/native-conversation.styles';

import { savedHistoryStyles as styles } from './NativeSavedHistoryModal.styles';

type SavedHistory = NonNullable<NativeConversationState['history']>;

const TOOL_STATE_LABEL = { completed: 'Done', failed: 'Failed', unfinished: 'No result' } as const;
const TOOL_STATE_COLOR = {
  completed: colors.statusOk,
  failed: colors.statusFail,
  unfinished: colors.textSecondary,
} as const;

/** Keeps adjacent saved pages merged across reads, so a tool split over two pages is one card. */
function useSavedOutputWindow(history: SavedHistory): SavedOutputWindow | undefined {
  const [read, setRead] = useState<{ page?: SavedHistory['page']; loaded?: SavedOutputWindow }>({});
  if (history.page && history.page !== read.page) {
    // Derived from the previous render's state: React re-renders immediately with the merged range.
    setRead({
      page: history.page,
      loaded: applySavedOutputPage(read.loaded, history.after, history.page),
    });
  }
  return read.loaded;
}

function RawDisclosure({ label, text, testID }: { label: string; text: string; testID: string }) {
  const [open, setOpen] = useState(false);
  return (
    <View>
      <Pressable
        testID={testID}
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        onPress={() => setOpen((value) => !value)}
        hitSlop={6}
      >
        <Text style={styles.disclosure}>
          {open ? '▾' : '▸'} {label}
        </Text>
      </Pressable>
      {open ? (
        <ScrollView horizontal={false} style={styles.rawBox} nestedScrollEnabled>
          <Text selectable style={styles.mono}>
            {text}
          </Text>
        </ScrollView>
      ) : null}
    </View>
  );
}

function SavedToolCard({ entry }: { entry: NativeTimelineEntry }) {
  const tool = entry.event.tool;
  const state = savedOutputToolState(entry);
  const command = nativeCommandText(tool);
  const raw = savedOutputRawTool(tool);
  return (
    <View
      testID="companion-saved-tool"
      style={[nativeStyles.card, state === 'failed' ? styles.errorCard : null]}
    >
      <View style={styles.cardHead}>
        <Text style={[nativeStyles.text, styles.flex]} numberOfLines={2}>
          {entry.text}
        </Text>
        <Text
          style={[
            styles.badge,
            { color: TOOL_STATE_COLOR[state], borderColor: TOOL_STATE_COLOR[state] },
          ]}
        >
          {TOOL_STATE_LABEL[state]}
        </Text>
      </View>
      {command ? (
        <Text selectable style={styles.mono}>
          {command}
        </Text>
      ) : null}
      {raw.input !== undefined ? (
        <RawDisclosure label="Raw input" text={raw.input} testID="companion-saved-tool-input" />
      ) : null}
      {raw.output !== undefined ? (
        <RawDisclosure label="Raw output" text={raw.output} testID="companion-saved-tool-output" />
      ) : null}
    </View>
  );
}

function SavedEntry({ entry }: { entry: NativeTimelineEntry }) {
  if (entry.kind === 'tool') return <SavedToolCard entry={entry} />;
  const error = isSavedOutputError(entry);
  return (
    <View style={[nativeStyles.card, error ? styles.errorCard : null]}>
      <Text style={error ? nativeStyles.error : nativeStyles.muted}>{entry.kind}</Text>
      <Text
        selectable
        style={entry.kind === 'thinking' ? [nativeStyles.text, styles.thinking] : nativeStyles.text}
      >
        {entry.text}
      </Text>
    </View>
  );
}

function Chip({
  label,
  active,
  onPress,
  testID,
}: {
  label: string;
  active: boolean;
  onPress: () => void;
  testID: string;
}) {
  return (
    <Pressable
      testID={testID}
      accessibilityRole="button"
      accessibilityState={{ selected: active }}
      style={[styles.chip, active ? styles.chipActive : null]}
      onPress={onPress}
    >
      <Text style={[styles.chipText, active ? styles.chipTextActive : null]}>{label}</Text>
    </Pressable>
  );
}

/** Read-only saved journal pages with tool cards, filters, Thinking toggle and search. */
export function SavedHistoryModal({
  history,
  onDismiss,
  onReadPage,
}: {
  history: SavedHistory;
  onDismiss: () => void;
  onReadPage: (after: number) => void;
}) {
  const loaded = useSavedOutputWindow(history);
  const [filter, setFilter] = useState<SavedOutputFilter>('all');
  const [thinking, setThinking] = useState(false);
  const [query, setQuery] = useState('');
  const entries = useMemo(
    () => savedOutputTimeline(loaded, { includeThinking: thinking }),
    [loaded, thinking],
  );
  const shown = useMemo(() => filterSavedOutput(entries, filter, query), [entries, filter, query]);
  const previous = savedOutputPreviousAfter(loaded);
  const next = savedOutputNextAfter(loaded);
  const range = loaded ? `Events ${loaded.startAfter + 1}–${loaded.cursor}` : 'No page read yet';
  return (
    <Modal transparent visible animationType="none" onRequestClose={onDismiss}>
      <View style={nativeStyles.historyShade}>
        <View style={[nativeStyles.historyDialog, styles.dialog]}>
          <View style={styles.cardHead}>
            <Text style={[nativeStyles.text, styles.title]}>Saved output</Text>
            <Pressable
              testID="companion-native-history-close"
              accessibilityRole="button"
              accessibilityLabel="Close saved output"
              style={styles.chip}
              onPress={onDismiss}
            >
              <Text style={styles.chipText}>Close</Text>
            </Pressable>
          </View>
          <Text style={nativeStyles.muted}>
            {history.loading ? 'Reading saved page…' : history.error || `${range}, read-only`}
          </Text>
          <ScrollView horizontal showsHorizontalScrollIndicator={false} style={styles.chipRow}>
            {SAVED_OUTPUT_FILTERS.map(({ id, label }) => (
              <Chip
                key={id}
                testID={`companion-saved-filter-${id}`}
                label={label}
                active={filter === id}
                onPress={() => setFilter(id)}
              />
            ))}
            <Chip
              testID="companion-saved-thinking"
              label="Thinking"
              active={thinking}
              onPress={() => setThinking((value) => !value)}
            />
          </ScrollView>
          <TextInput
            testID="companion-saved-search"
            value={query}
            onChangeText={setQuery}
            placeholder="Search saved output"
            placeholderTextColor={colors.textMuted}
            autoCapitalize="none"
            autoCorrect={false}
            style={styles.search}
          />
          <FlatList
            style={styles.flex}
            data={shown}
            keyExtractor={(entry) => String(entry.key)}
            renderItem={({ item }) => <SavedEntry entry={item} />}
            ItemSeparatorComponent={Separator}
            ListEmptyComponent={
              <Text style={nativeStyles.muted}>
                {entries.length
                  ? 'Nothing matches this filter.'
                  : history.loading
                    ? ''
                    : 'No events.'}
              </Text>
            }
          />
          <View style={styles.cardHead}>
            <Pressable
              testID="companion-saved-previous"
              accessibilityRole="button"
              disabled={history.loading || previous === undefined}
              style={[styles.chip, previous === undefined ? styles.disabled : null]}
              onPress={() => previous !== undefined && onReadPage(previous)}
            >
              <Text style={styles.chipText}>Earlier page</Text>
            </Pressable>
            <Text style={nativeStyles.muted}>
              {shown.length} of {entries.length}
            </Text>
            <Pressable
              testID="companion-saved-next"
              accessibilityRole="button"
              disabled={history.loading || next === undefined}
              style={[styles.chip, next === undefined ? styles.disabled : null]}
              onPress={() => next !== undefined && onReadPage(next)}
            >
              <Text style={styles.chipText}>Later page</Text>
            </Pressable>
          </View>
        </View>
      </View>
    </Modal>
  );
}

function Separator() {
  return <View style={styles.separator} />;
}
