// ADR-079 section 4: linked-work chip and `+ Link` sheet for the open conversation.
import { memo, useCallback, useEffect, useState } from 'react';
import {
  Linking,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';

import type {
  NativeSessionInfo,
  NativeSessionWorkLinks,
  NativeSessionWorkLinksInput,
  NativeSessionWorkLinksRemoval,
} from '@farmslot/protocol';

import { SegmentedControl } from '../../../components/ui/SegmentedControl';
import {
  LINK_KIND_PLACEHOLDER,
  type LinkedWorkRow,
  linkedWorkRows,
  linkInputForKind,
  type LinkKind,
  requestNativeSessionLinksUpdate,
} from '../../../lib/native-session-links';
import { colors, fonts, spacing } from '../../../lib/theme';
import { nativeStyles as styles } from '../styles/native-conversation.styles';

const KIND_OPTIONS = (['pr', 'ticket', 'run', 'drop'] as const).map((value) => ({
  value,
  label: value === 'pr' ? 'PR' : `${value.charAt(0).toUpperCase()}${value.slice(1)}`,
  testID: `companion-native-link-kind-${value}`,
}));

function LinkRow({
  row,
  busy,
  onOpen,
  onRemove,
}: {
  row: LinkedWorkRow;
  busy: boolean;
  onOpen: (row: LinkedWorkRow) => void;
  onRemove: (remove: NativeSessionWorkLinksRemoval) => void;
}) {
  return (
    <View testID={`companion-native-link-${row.key}`} style={sheetStyles.row}>
      <Pressable
        accessibilityRole="link"
        disabled={!row.target}
        style={sheetStyles.rowLabel}
        onPress={() => onOpen(row)}
      >
        <Text style={sheetStyles.label} numberOfLines={1}>
          {row.label}
          {row.auto ? '  auto' : ''}
        </Text>
      </Pressable>
      <Pressable
        testID={`companion-native-link-remove-${row.key}`}
        accessibilityRole="button"
        accessibilityHint={row.auto ? 'Auto-attachment will not add it again' : undefined}
        disabled={busy}
        style={styles.compactAction}
        onPress={() => onRemove(row.remove)}
      >
        <Text style={styles.compactActionText}>{row.auto ? 'Dismiss' : 'Remove'}</Text>
      </Pressable>
    </View>
  );
}

/** Kind picker plus one input; the draft clears only after the gateway accepts the link. */
function AddLinkForm({
  busy,
  error,
  onLink,
}: {
  busy: boolean;
  error: string;
  onLink: (kind: LinkKind, draft: string) => Promise<boolean>;
}) {
  const [kind, setKind] = useState<LinkKind>('pr');
  const [draft, setDraft] = useState('');
  const add = () => {
    void onLink(kind, draft).then((linked) => {
      if (linked) setDraft('');
    });
  };
  return (
    <>
      <SegmentedControl size="sm" options={KIND_OPTIONS} value={kind} onChange={setKind} />
      <View style={sheetStyles.row}>
        <TextInput
          testID="companion-native-link-input"
          style={sheetStyles.input}
          placeholder={LINK_KIND_PLACEHOLDER[kind]}
          placeholderTextColor={colors.textMuted}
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
          <Text style={styles.compactActionText}>Link</Text>
        </Pressable>
      </View>
      {error ? (
        <Text testID="companion-native-link-error" style={sheetStyles.error}>
          {error}
        </Text>
      ) : null}
    </>
  );
}

/** Header chip that counts linked work and opens the sheet to attach, remove, or dismiss links. */
export const NativeLinkedWorkButton = memo(function NativeLinkedWorkButton({
  session,
}: {
  session: NativeSessionInfo;
}) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  // The update result stands in until the next session read carries the same links.
  const [saved, setSaved] = useState<NativeSessionWorkLinks | undefined>();
  useEffect(() => setSaved(undefined), [session.id, session.workLinks]);
  const links = saved ?? session.workLinks;
  const rows = linkedWorkRows(links);

  const update = useCallback(
    async (change: {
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
        setSaved(result.workLinks);
        return true;
      } catch (cause) {
        // The gateway rejects bad or over-cap links with a message the operator can act on.
        setError(cause instanceof Error ? cause.message : String(cause));
        return false;
      } finally {
        setBusy(false);
      }
    },
    [session],
  );

  const link = useCallback(
    async (kind: LinkKind, draft: string) => {
      const parsed = linkInputForKind(kind, draft, links?.repo);
      if (parsed.ok) return update({ add: parsed.add });
      setError(parsed.error);
      return false;
    },
    [links?.repo, update],
  );

  const openRow = useCallback((row: LinkedWorkRow) => {
    if (!row.target) return;
    const target = row.target;
    // The router loads on first in-app open, so the header carries no router import.
    const opening =
      'url' in target
        ? Linking.openURL(target.url)
        : import('expo-router').then(({ router }) => {
            setOpen(false);
            router.push(target.href);
          });
    opening.catch((cause: unknown) =>
      setError(cause instanceof Error ? cause.message : String(cause)),
    );
  }, []);

  return (
    <>
      <Pressable
        testID="companion-native-links-toggle"
        accessibilityRole="button"
        accessibilityLabel={rows.length ? `Linked work: ${rows.length}` : 'Link work'}
        style={styles.artifactsBadge}
        onPress={() => setOpen(true)}
      >
        <Text style={styles.artifactsBadgeText}>
          {rows.length ? `Links (${rows.length})` : '+ Link'}
        </Text>
      </Pressable>
      {open ? (
        <Modal transparent visible animationType="fade" onRequestClose={() => setOpen(false)}>
          <View style={styles.historyShade}>
            <View testID="companion-native-links-sheet" style={styles.artifactsSheet}>
              <View style={styles.artifactsSheetHeader}>
                <Text style={styles.heading}>Linked work ({rows.length})</Text>
                <Pressable
                  testID="companion-native-links-close"
                  accessibilityRole="button"
                  style={styles.compactAction}
                  onPress={() => setOpen(false)}
                >
                  <Text style={styles.compactActionText}>Close</Text>
                </Pressable>
              </View>
              <ScrollView contentContainerStyle={styles.artifactsSheetList}>
                {rows.map((row) => (
                  <LinkRow
                    key={row.key}
                    row={row}
                    busy={busy}
                    onOpen={openRow}
                    onRemove={(remove) => void update({ remove })}
                  />
                ))}
                <AddLinkForm busy={busy} error={error} onLink={link} />
              </ScrollView>
            </View>
          </View>
        </Modal>
      ) : null}
    </>
  );
});

const sheetStyles = StyleSheet.create({
  row: { alignItems: 'center', flexDirection: 'row', gap: spacing.sm },
  rowLabel: { flex: 1 },
  label: { color: colors.textPrimary, fontFamily: fonts.mono, fontSize: fonts.sizeXs },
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
