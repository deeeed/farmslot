// ADR-079 section 4: linked-work chip and `+ Link` sheet for the open conversation.
import { lazy, memo, Suspense, useCallback, useEffect, useState } from 'react';
import { Linking, Pressable, StyleSheet, Text, TextInput, View } from 'react-native';

import {
  type DropItem,
  type NativeSessionInfo,
  type NativeSessionWorkLinks,
  type NativeSessionWorkLinksInput,
  type NativeSessionWorkLinksRemoval,
  parseSessionWorkLinkInput,
  resolveSessionWorkLinkDrops,
  SESSION_WORK_LINK_SEARCH_MIN,
  type SessionWorkLinkFilter,
  type SessionWorkLinkItem,
  sessionWorkLinkItems,
  type SessionWorkLinkKind,
  sessionWorkLinkList,
} from '@farmslot/protocol';

import {
  BottomSheet,
  BottomSheetHeader,
  BottomSheetScrollView,
} from '../../../components/BottomSheet';
import { InlineSearchInput } from '../../../components/InlineSearchInput';
import { SegmentedControl } from '../../../components/ui/SegmentedControl';
import { requestNativeSessionLinksUpdate } from '../../../lib/sessions-screen';
import { colors, fonts, radii, spacing, tabularNums } from '../../../lib/theme';
import { nativeStyles as styles } from '../styles/native-conversation.styles';

import { NativeLinkRow } from './NativeLinkRow';

const LINK_KIND_PLACEHOLDER: Readonly<Record<SessionWorkLinkKind, string>> = {
  pr: 'PR URL, owner/name#123, or #123',
  ticket: 'ABC-123 or jira:ABC-123, optionally followed by its URL',
  run: 'Run id',
  drop: 'Drop id',
};

const KIND_OPTIONS = (['pr', 'ticket', 'run', 'drop'] as const).map((value) => ({
  value,
  label: value === 'pr' ? 'PR' : `${value.charAt(0).toUpperCase()}${value.slice(1)}`,
  testID: `companion-native-link-kind-${value}`,
}));

function HeaderAction({
  label,
  testID,
  selected,
  accessibilityLabel,
  onPress,
}: {
  label: string;
  testID: string;
  selected?: boolean;
  accessibilityLabel?: string;
  onPress: () => void;
}) {
  return (
    <Pressable
      testID={testID}
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      accessibilityState={selected === undefined ? undefined : { selected }}
      hitSlop={spacing.sm}
      style={styles.compactAction}
      onPress={onPress}
    >
      <Text style={sheetStyles.actionText}>{label}</Text>
    </Pressable>
  );
}

/** Kind picker plus one input; a rejected draft stays in place to be corrected. */
function AddLinkForm({
  busy,
  onLink,
  onCancel,
}: {
  busy: boolean;
  onLink: (kind: SessionWorkLinkKind, draft: string) => void;
  onCancel: () => void;
}) {
  const [kind, setKind] = useState<SessionWorkLinkKind>('pr');
  const [draft, setDraft] = useState('');
  const add = () => onLink(kind, draft);
  return (
    <View testID="companion-native-link-form" style={sheetStyles.form}>
      <View style={sheetStyles.formHeader}>
        <Text accessibilityRole="header" style={sheetStyles.formTitle}>
          Link work item
        </Text>
        <HeaderAction label="Cancel" testID="companion-native-link-cancel" onPress={onCancel} />
      </View>
      <SegmentedControl size="sm" options={KIND_OPTIONS} value={kind} onChange={setKind} />
      <View style={sheetStyles.row}>
        <TextInput
          testID="companion-native-link-input"
          accessibilityLabel={LINK_KIND_PLACEHOLDER[kind]}
          style={sheetStyles.input}
          placeholder={LINK_KIND_PLACEHOLDER[kind]}
          placeholderTextColor={colors.textSecondary}
          autoCapitalize="none"
          autoCorrect={false}
          editable={!busy}
          value={draft}
          onChangeText={setDraft}
          onSubmitEditing={add}
        />
        <Pressable
          testID="companion-native-link-add"
          accessibilityRole="button"
          disabled={busy}
          style={styles.compactAction}
          onPress={add}
        >
          <Text style={sheetStyles.actionText}>Link</Text>
        </Pressable>
      </View>
    </View>
  );
}

/** The drop list loads with the sheet's first open, keeping the header free of store imports. */
const NativeLinkedWorkRows = lazy(() =>
  import('./NativeLinkedWorkRows').then(({ NativeLinkedWorkRows: rows }) => ({ default: rows })),
);

interface LinkedWorkListProps {
  links: NativeSessionWorkLinks | undefined;
  editing: boolean;
  busy: boolean;
  onOpen: (row: SessionWorkLinkItem) => void;
  onRemove: (remove: NativeSessionWorkLinksRemoval) => void;
}

/** Filter chips and search stay above the scrolling rows. */
function LinkedWorkList({ links, editing, busy, onOpen, onRemove }: LinkedWorkListProps) {
  // Lives as long as the open sheet, so it is not URL state.
  const [chosen, setChosen] = useState<SessionWorkLinkFilter>('all');
  const [query, setQuery] = useState('');
  const [showFolded, setShowFolded] = useState(false);
  const items = sessionWorkLinkItems(links);
  // Removing the last link of a kind drops its filter for good.
  if (chosen !== 'all' && !items.some((item) => item.kind === chosen)) setChosen('all');
  const renderRow = (row: SessionWorkLinkItem, opens = true) => (
    <NativeLinkRow
      key={`${row.kind}:${row.id}`}
      row={row}
      editing={editing}
      busy={busy}
      onOpen={opens ? onOpen : undefined}
      onRemove={onRemove}
    />
  );
  const render = (drops?: readonly DropItem[]) => {
    const { filters, filter, rows, folded } = sessionWorkLinkList(
      resolveSessionWorkLinkDrops(items, drops),
      { drops, filter: chosen, query },
    );
    return (
      <>
        <View style={sheetStyles.filters}>
          {filters.map((chip) => {
            const selected = chip.value === filter;
            return (
              <Pressable
                key={chip.value}
                testID={`companion-native-links-filter-${chip.value}`}
                accessibilityRole="button"
                accessibilityLabel={`${chip.label}: ${chip.count}`}
                accessibilityState={{ selected }}
                hitSlop={spacing.sm}
                style={[sheetStyles.chip, selected && sheetStyles.chipSelected]}
                onPress={() => setChosen(chip.value)}
              >
                <Text style={[sheetStyles.chipText, selected && sheetStyles.chipTextSelected]}>
                  {chip.label} {chip.count}
                </Text>
              </Pressable>
            );
          })}
        </View>
        {items.length >= SESSION_WORK_LINK_SEARCH_MIN || query ? (
          <InlineSearchInput
            testID="companion-native-links-search"
            value={query}
            onChangeText={setQuery}
            placeholder="Search linked work"
          />
        ) : null}
        <BottomSheetScrollView
          contentContainerStyle={sheetStyles.list}
          keyboardShouldPersistTaps="handled"
        >
          {rows.map((row) => renderRow(row))}
          {folded ? (
            <Pressable
              testID="companion-native-links-folded"
              accessibilityRole="button"
              accessibilityState={{ expanded: showFolded }}
              hitSlop={spacing.sm}
              onPress={() => setShowFolded(!showFolded)}
            >
              <Text style={sheetStyles.empty}>
                {showFolded ? '▾' : '▸'} {folded.label}
              </Text>
            </Pressable>
          ) : rows.length ? null : (
            <Text style={sheetStyles.empty}>No linked work matches.</Text>
          )}
          {showFolded ? folded?.rows.map((row) => renderRow(row, !folded.expired)) : null}
        </BottomSheetScrollView>
      </>
    );
  };
  // Rows with short drop ids stand in until the drop list loads.
  return (
    <Suspense fallback={render()}>
      <NativeLinkedWorkRows>{render}</NativeLinkedWorkRows>
    </Suspense>
  );
}

/** Sends link changes to the gateway; `update` resolves to whether the change was saved. */
function useLinksUpdate(
  session: NativeSessionInfo,
  onSaved: (links: NativeSessionWorkLinks) => void,
) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const update = async (change: {
    add?: NativeSessionWorkLinksInput;
    remove?: NativeSessionWorkLinksRemoval;
  }) => {
    setBusy(true);
    setError('');
    try {
      // The connection store loads on first use, keeping the header free of its imports.
      const { useConnectionStore } = await import('../../../store/connection');
      const client = useConnectionStore.getState().client;
      if (!client) throw new Error('Not connected to a gateway.');
      const result = await requestNativeSessionLinksUpdate(client, session, change);
      onSaved(result.workLinks);
      return true;
    } catch (cause) {
      // The gateway rejects bad or over-cap links with a message the operator can act on.
      setError(cause instanceof Error ? cause.message : String(cause));
      return false;
    } finally {
      setBusy(false);
    }
  };
  return { busy, error, setError, update };
}

/** Mounted per open, so the filter, search, draft and edit mode never outlive the sheet. */
function LinkedWorkSheet({
  session,
  links,
  onSaved,
  onClose,
}: {
  session: NativeSessionInfo;
  links: NativeSessionWorkLinks | undefined;
  onSaved: (links: NativeSessionWorkLinks) => void;
  onClose: () => void;
}) {
  const count = sessionWorkLinkItems(links).length;
  const [adding, setAdding] = useState(count === 0);
  const [editing, setEditing] = useState(false);
  const { busy, error, setError, update } = useLinksUpdate(session, onSaved);

  const showForm = (next: boolean) => {
    setAdding(next);
    setError('');
  };

  const link = (kind: SessionWorkLinkKind, draft: string) => {
    const parsed = parseSessionWorkLinkInput(draft, { kind, defaultRepo: links?.repo });
    if (!parsed.ok) return setError(parsed.error);
    void update({ add: parsed.add }).then((linked) => {
      if (linked) setAdding(false);
    });
  };

  const openRow = ({ kind, id, url }: SessionWorkLinkItem) => {
    // Runs and drops open in-app; the router loads on first use, so the header imports none.
    const opening = url
      ? Linking.openURL(url)
      : kind === 'run' || kind === 'drop'
        ? import('expo-router').then(({ router }) => {
            onClose();
            if (kind === 'run') router.push({ pathname: '/run/[id]', params: { id } });
            else router.push({ pathname: '/drops', params: { drop: id } });
          })
        : undefined;
    opening?.catch((cause: unknown) =>
      setError(cause instanceof Error ? cause.message : String(cause)),
    );
  };

  return (
    <BottomSheet
      presentation="modal"
      visible
      onClose={onClose}
      keyboardAvoiding
      // Always on: toggling it with the list would remount the form and lose its draft.
      enableBodyDrag
      testID="companion-native-links-sheet"
      backdropTestID="companion-native-links-backdrop"
      backdropAccessibilityLabel="Close linked work sheet"
      bodyStyle={sheetStyles.body}
      header={
        <BottomSheetHeader
          title={`Linked work (${count})`}
          actions={
            <>
              {count ? (
                <HeaderAction
                  label={editing ? 'Done' : 'Edit'}
                  accessibilityLabel={editing ? 'Done editing links' : 'Edit links'}
                  testID="companion-native-links-edit"
                  selected={editing}
                  onPress={() => setEditing(!editing)}
                />
              ) : null}
              <HeaderAction
                label="+ Add"
                accessibilityLabel="Link work item"
                testID="companion-native-links-add-toggle"
                selected={adding}
                onPress={() => showForm(!adding)}
              />
            </>
          }
          closeLabel="Close"
          closeTestID="companion-native-links-close"
          onClose={onClose}
        />
      }
    >
      {adding ? <AddLinkForm busy={busy} onLink={link} onCancel={() => showForm(false)} /> : null}
      {error ? (
        <Text testID="companion-native-link-error" style={sheetStyles.error}>
          {error}
        </Text>
      ) : null}
      {count ? (
        <LinkedWorkList
          links={links}
          editing={editing}
          busy={busy}
          onOpen={openRow}
          onRemove={(remove) => void update({ remove })}
        />
      ) : (
        <Text style={sheetStyles.empty}>No linked work yet.</Text>
      )}
    </BottomSheet>
  );
}

/** Header chip that counts linked work and opens the sheet to find, attach or remove links. */
export const NativeLinkedWorkButton = memo(function NativeLinkedWorkButton({
  session,
}: {
  session: NativeSessionInfo;
}) {
  const [open, setOpen] = useState(false);
  const close = useCallback(() => setOpen(false), []);
  // The update result stands in until the next session read carries the same links.
  const [saved, setSaved] = useState<NativeSessionWorkLinks | undefined>();
  useEffect(() => setSaved(undefined), [session.id, session.workLinks]);
  const links = saved ?? session.workLinks;
  const count = sessionWorkLinkItems(links).length;

  return (
    <>
      <Pressable
        testID="companion-native-links-toggle"
        accessibilityRole="button"
        accessibilityLabel={count ? `Linked work: ${count}` : 'Link work'}
        style={styles.artifactsBadge}
        onPress={() => setOpen(true)}
      >
        <Text style={styles.artifactsBadgeText}>{count ? `Links (${count})` : '+ Link'}</Text>
      </Pressable>
      {open ? (
        <LinkedWorkSheet session={session} links={links} onSaved={setSaved} onClose={close} />
      ) : null}
    </>
  );
});

const sheetStyles = StyleSheet.create({
  body: { gap: spacing.md, paddingHorizontal: spacing.xl, paddingTop: spacing.md },
  list: { gap: spacing.sm },
  actionText: { color: colors.accentHover, fontSize: fonts.sizeXs, fontWeight: '700' },
  form: {
    backgroundColor: colors.bgSurface,
    borderColor: colors.borderStrong,
    borderRadius: radii.md,
    borderWidth: 1,
    gap: spacing.md,
    padding: spacing.md,
  },
  formHeader: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: spacing.sm,
    justifyContent: 'space-between',
  },
  formTitle: { color: colors.textPrimary, fontSize: fonts.sizeSm, fontWeight: '700' },
  filters: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm },
  chip: {
    backgroundColor: colors.bgCard,
    borderColor: colors.borderSubtle,
    borderRadius: radii.pill,
    borderWidth: 1,
    justifyContent: 'center',
    minHeight: 28,
    paddingHorizontal: spacing.md,
  },
  chipSelected: { backgroundColor: colors.bgCardHover, borderColor: colors.accentHover },
  chipText: { ...tabularNums, color: colors.textSecondary, fontSize: 11, fontWeight: '700' },
  chipTextSelected: { color: colors.textPrimary },
  empty: { color: colors.textSecondary, fontSize: fonts.sizeSm },
  row: { alignItems: 'center', flexDirection: 'row', gap: spacing.sm },
  input: {
    flex: 1,
    backgroundColor: colors.bgCard,
    borderRadius: 8,
    color: colors.textPrimary,
    fontFamily: fonts.mono,
    fontSize: 12,
    paddingHorizontal: spacing.sm,
    paddingVertical: spacing.xs,
  },
  error: { color: colors.statusFail, fontSize: fonts.sizeXs },
});
