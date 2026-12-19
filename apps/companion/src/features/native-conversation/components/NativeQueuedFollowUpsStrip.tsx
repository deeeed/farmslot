import { memo, type ReactNode, useCallback, useState } from 'react';
import { Pressable, ScrollView, Text, TextInput, useWindowDimensions, View } from 'react-native';

import type { NativeChatAttachmentRef } from '@farmslot/protocol';
import {
  formatNativeQueuedAttachmentCount,
  formatNativeQueuedHeader,
  formatNativeQueuedTruncatedNotice,
  NATIVE_QUEUED_LEGACY_HINT,
  type NativeQueuedFollowUp,
  nativeQueuedRowStatus,
  summarizeNativeQueuedFollowUp,
} from '@farmslot/protocol/native-session-models/queued-followups';

import { colors } from '../../../lib/theme';

import { NativeMessageAttachments } from './NativeMessageAttachments';
import { queuedStripStyles as styles } from './NativeQueuedFollowUpsStrip.styles';

export type QueuedEditResult = { ok: true } | { ok: false; error: string };

export interface QueuedEditState {
  commandId: string;
  draft: string;
  saving: boolean;
  error: string;
}

/** The rows scroll past this share of the window, so the input below stays above the keyboard. */
const QUEUE_HEIGHT_SHARE = 0.22;

export interface NativeQueuedFollowUpsStripProps {
  items: readonly NativeQueuedFollowUp[];
  /** Files of the messages this client sent, by command. The host only reports a count. */
  attachments?: Readonly<Record<string, readonly NativeChatAttachmentRef[]>>;
  attachmentPreviewUris?: Readonly<Record<string, string>>;
  disabled: boolean;
  onSteer?: (item: NativeQueuedFollowUp) => void;
  onCancel: (item: NativeQueuedFollowUp) => void;
  onEdit?: (item: NativeQueuedFollowUp, text: string) => Promise<QueuedEditResult>;
  onSteerAll?: (items: readonly NativeQueuedFollowUp[]) => void;
}

export function toggleQueuedFollowUpExpanded(
  current: Readonly<Record<string, boolean>>,
  commandId: string,
): Readonly<Record<string, boolean>> {
  return { ...current, [commandId]: !current[commandId] };
}

function QueuedFollowUpInlineEditor({
  item,
  editState,
  onChangeDraft,
  onSave,
  onCancelEdit,
}: {
  item: NativeQueuedFollowUp;
  editState: QueuedEditState;
  onChangeDraft: (text: string) => void;
  onSave: () => void;
  onCancelEdit: () => void;
}) {
  const attachmentPill = formatNativeQueuedAttachmentCount(item.attachmentCount);
  const saveDisabled = editState.saving || !editState.draft.trim();
  return (
    <View testID="companion-native-queued-item" style={styles.card}>
      <View style={styles.headerRow}>
        <View style={styles.badge}>
          <Text style={styles.badgeText}>EDITING</Text>
        </View>
        {!item.isLocal ? (
          <View testID="companion-native-queued-origin" style={styles.originChip}>
            <Text style={styles.originChipText}>Other client</Text>
          </View>
        ) : null}
        {attachmentPill ? (
          <View testID="companion-native-queued-attachments" style={styles.attachmentChip}>
            <Text style={styles.attachmentChipText}>{attachmentPill}</Text>
          </View>
        ) : null}
      </View>
      <TextInput
        testID="companion-native-queued-edit-input"
        accessibilityLabel="Edit queued follow-up"
        multiline
        editable={!editState.saving}
        value={editState.draft}
        onChangeText={onChangeDraft}
        placeholder="Edit queued prompt…"
        placeholderTextColor={colors.textMuted}
        style={styles.editInput}
      />
      {editState.error ? (
        <Text testID="companion-native-queued-edit-error" style={styles.editError}>
          {editState.error}
        </Text>
      ) : null}
      <View style={styles.footerRow}>
        <Text style={styles.metaText}>{nativeQueuedRowStatus(item) ?? ''}</Text>
        <View style={styles.actionsRow}>
          <Pressable
            testID="companion-native-queued-edit-save"
            accessibilityRole="button"
            accessibilityLabel="Save"
            accessibilityState={{ disabled: saveDisabled }}
            disabled={saveDisabled}
            style={[styles.steerButton, saveDisabled && styles.disabled]}
            onPress={onSave}
          >
            <Text style={styles.steerButtonText}>{editState.saving ? 'Saving…' : 'Save'}</Text>
          </Pressable>
          <Pressable
            testID="companion-native-queued-edit-cancel"
            accessibilityRole="button"
            accessibilityLabel="Cancel edit"
            accessibilityState={{ disabled: editState.saving }}
            disabled={editState.saving}
            style={[styles.cancelButton, editState.saving && styles.disabled]}
            onPress={onCancelEdit}
          >
            <Text style={styles.cancelButtonText}>Cancel</Text>
          </Pressable>
        </View>
      </View>
    </View>
  );
}

function QueuedFollowUpChips({
  item,
  attachmentPill,
}: {
  item: NativeQueuedFollowUp;
  attachmentPill: string | undefined;
}) {
  return (
    <>
      {!item.isLocal && (item.text?.trim() || item.attachmentCount > 0) ? (
        <View testID="companion-native-queued-origin" style={styles.originChip}>
          <Text style={styles.originChipText}>Other client</Text>
        </View>
      ) : null}
      {attachmentPill ? (
        <View testID="companion-native-queued-attachments" style={styles.attachmentChip}>
          <Text style={styles.attachmentChipText}>{attachmentPill}</Text>
        </View>
      ) : null}
    </>
  );
}

/** One tight line: optional chips and the first prompt line; tapping it expands the full text. */
function QueuedFollowUpPreview({
  item,
  preview,
  attachmentPill,
  hasFullText,
  expanded,
  onToggle,
}: {
  item: NativeQueuedFollowUp;
  preview: string;
  attachmentPill: string | undefined;
  hasFullText: boolean;
  expanded: boolean;
  onToggle: (commandId: string) => void;
}) {
  const content = (
    <>
      <QueuedFollowUpChips item={item} attachmentPill={attachmentPill} />
      <Text numberOfLines={1} style={styles.preview}>
        {preview}
      </Text>
    </>
  );
  if (!hasFullText) return <View style={styles.previewRow}>{content}</View>;
  return (
    <Pressable
      testID="companion-native-queued-toggle"
      accessibilityRole="button"
      accessibilityState={{ expanded }}
      accessibilityLabel="Toggle queued prompt preview"
      style={styles.previewRow}
      onPress={() => onToggle(item.commandId)}
    >
      {content}
    </Pressable>
  );
}

function QueuedFollowUpActions({
  item,
  disabled,
  showInlineEdit,
  onSteer,
  onCancel,
  onEditStart,
}: {
  item: NativeQueuedFollowUp;
  disabled: boolean;
  showInlineEdit: boolean;
  onSteer?: (item: NativeQueuedFollowUp) => void;
  onCancel: (item: NativeQueuedFollowUp) => void;
  onEditStart?: (item: NativeQueuedFollowUp) => void;
}) {
  const cancelLabel = !showInlineEdit && item.editable ? 'Edit' : 'Cancel';
  return (
    <View style={styles.actionsRow}>
      {item.steerable && onSteer ? (
        <Pressable
          testID="companion-native-queued-strip-steer"
          accessibilityRole="button"
          accessibilityLabel="Steer"
          accessibilityHint="Interrupts the current turn and sends this message"
          accessibilityState={{ disabled }}
          disabled={disabled}
          style={[styles.steerButton, disabled && styles.disabled]}
          onPress={() => onSteer(item)}
        >
          <Text style={styles.steerButtonText}>Steer</Text>
        </Pressable>
      ) : null}
      {showInlineEdit ? (
        <Pressable
          testID="companion-native-queued-strip-edit"
          accessibilityRole="button"
          accessibilityLabel="Edit"
          accessibilityHint="Edit queued message in place"
          accessibilityState={{ disabled }}
          disabled={disabled}
          style={[styles.cancelButton, disabled && styles.disabled]}
          onPress={() => onEditStart?.(item)}
        >
          <Text style={styles.cancelButtonText}>Edit</Text>
        </Pressable>
      ) : null}
      {item.cancelable ? (
        <Pressable
          testID="companion-native-queued-strip-cancel"
          accessibilityRole="button"
          accessibilityLabel={cancelLabel}
          accessibilityState={{ disabled }}
          disabled={disabled}
          style={[styles.cancelButton, disabled && styles.disabled]}
          onPress={() => onCancel(item)}
        >
          <Text style={styles.cancelButtonText}>{cancelLabel}</Text>
        </Pressable>
      ) : null}
    </View>
  );
}

export function QueuedFollowUpRow({
  item,
  attachments,
  attachmentPreviewUris,
  expanded,
  disabled,
  editState,
  onToggle,
  onSteer,
  onCancel,
  onEditStart,
  onEditDraftChange,
  onEditSave,
  onEditCancel,
}: {
  item: NativeQueuedFollowUp;
  attachments?: readonly NativeChatAttachmentRef[];
  attachmentPreviewUris?: Readonly<Record<string, string>>;
  expanded: boolean;
  disabled: boolean;
  editState?: QueuedEditState;
  onToggle: (commandId: string) => void;
  onSteer?: (item: NativeQueuedFollowUp) => void;
  onCancel: (item: NativeQueuedFollowUp) => void;
  onEditStart?: (item: NativeQueuedFollowUp) => void;
  onEditDraftChange?: (text: string) => void;
  onEditSave?: () => void;
  onEditCancel?: () => void;
}) {
  if (editState && editState.commandId === item.commandId) {
    return (
      <QueuedFollowUpInlineEditor
        item={item}
        editState={editState}
        onChangeDraft={onEditDraftChange ?? (() => {})}
        onSave={onEditSave ?? (() => {})}
        onCancelEdit={onEditCancel ?? (() => {})}
      />
    );
  }

  const preview = summarizeNativeQueuedFollowUp(item);
  const attachmentPill = attachments?.length
    ? undefined
    : formatNativeQueuedAttachmentCount(item.attachmentCount);
  const hasFullText = Boolean(item.text?.trim());
  const isLegacyFallback = !hasFullText && !item.isLocal && item.attachmentCount === 0;
  const showInlineEdit = item.inlineEditable && Boolean(onEditStart);
  const status = nativeQueuedRowStatus(item);

  return (
    <View testID="companion-native-queued-item" style={styles.card}>
      <View style={styles.headerRow}>
        <QueuedFollowUpPreview
          item={item}
          preview={preview}
          attachmentPill={attachmentPill}
          hasFullText={hasFullText}
          expanded={expanded}
          onToggle={onToggle}
        />
        <QueuedFollowUpActions
          item={item}
          disabled={disabled}
          showInlineEdit={showInlineEdit}
          onSteer={onSteer}
          onCancel={onCancel}
          onEditStart={onEditStart}
        />
      </View>
      {status ? (
        <Text testID="companion-native-queued-status" style={styles.metaText}>
          {status}
        </Text>
      ) : null}
      <NativeMessageAttachments attachments={attachments} previewUris={attachmentPreviewUris} />
      {hasFullText && expanded ? (
        <View testID="companion-native-queued-full-text" style={styles.body}>
          <Text selectable style={styles.fullText}>
            {item.text}
          </Text>
          {item.textTruncated ? (
            <Text testID="companion-native-queued-truncated" style={styles.mutedText}>
              {formatNativeQueuedTruncatedNotice()}
            </Text>
          ) : null}
        </View>
      ) : null}
      {isLegacyFallback ? (
        <Text testID="companion-native-queued-legacy-hint" style={styles.legacyHint}>
          {NATIVE_QUEUED_LEGACY_HINT}
        </Text>
      ) : null}
    </View>
  );
}

function QueuedRows({ children }: { children: ReactNode }) {
  const { height } = useWindowDimensions();
  return (
    <ScrollView
      testID="companion-native-queued-rows"
      style={{ maxHeight: Math.round(height * QUEUE_HEIGHT_SHARE) }}
      contentContainerStyle={styles.strip}
      keyboardShouldPersistTaps="handled"
      nestedScrollEnabled
    >
      {children}
    </ScrollView>
  );
}

/**
 * Compact composer strip listing host-confirmed queued follow-up messages (including prompts
 * queued from other clients) with tap-to-expand preview, inline editing, and `Steer all (N)`.
 */
export const NativeQueuedFollowUpsStrip = memo(function NativeQueuedFollowUpsStrip({
  items,
  attachments,
  attachmentPreviewUris,
  disabled,
  onSteer,
  onCancel,
  onEdit,
  onSteerAll,
}: NativeQueuedFollowUpsStripProps) {
  const [expandedById, setExpandedById] = useState<Readonly<Record<string, boolean>>>({});
  const [editState, setEditState] = useState<QueuedEditState | undefined>();

  const handleToggle = useCallback((commandId: string) => {
    setExpandedById((current) => toggleQueuedFollowUpExpanded(current, commandId));
  }, []);

  const handleEditStart = useCallback((item: NativeQueuedFollowUp) => {
    if (!item.inlineEditable) return;
    setEditState({
      commandId: item.commandId,
      draft: item.text ?? '',
      saving: false,
      error: '',
    });
  }, []);

  const handleEditDraftChange = useCallback((draft: string) => {
    setEditState((current) => (current ? { ...current, draft, error: '' } : current));
  }, []);

  const handleEditCancel = useCallback(() => {
    setEditState(undefined);
  }, []);

  const handleEditSave = useCallback(async () => {
    if (!editState || editState.saving || !onEdit) return;
    const target = items.find((entry) => entry.commandId === editState.commandId);
    if (!target) {
      setEditState(undefined);
      return;
    }
    if (!editState.draft.trim()) {
      setEditState((current) =>
        current ? { ...current, error: 'Message cannot be empty.' } : current,
      );
      return;
    }
    setEditState((current) => (current ? { ...current, saving: true, error: '' } : current));
    const result = await onEdit(target, editState.draft);
    if (result.ok) {
      setEditState(undefined);
    } else {
      setEditState((current) =>
        current && current.commandId === target.commandId
          ? { ...current, saving: false, error: result.error }
          : current,
      );
    }
  }, [editState, items, onEdit]);

  if (!items.length) return null;

  const activeEdit =
    editState && items.some((item) => item.commandId === editState.commandId)
      ? editState
      : undefined;

  return (
    <View testID="companion-native-queued-strip" style={styles.strip}>
      <View testID="companion-native-queued-header" style={styles.queueHeader}>
        <Text style={styles.queueHeaderCount}>{formatNativeQueuedHeader(items.length)}</Text>
        {items.length >= 2 && onSteerAll ? (
          <Pressable
            testID="companion-native-queued-steer-all"
            accessibilityRole="button"
            accessibilityLabel={`Steer all (${items.length})`}
            accessibilityHint="Interrupt current turn and send all queued messages together"
            accessibilityState={{ disabled: disabled || Boolean(activeEdit?.saving) }}
            disabled={disabled || Boolean(activeEdit?.saving)}
            style={[
              styles.steerButton,
              (disabled || Boolean(activeEdit?.saving)) && styles.disabled,
            ]}
            onPress={() => {
              setEditState(undefined);
              onSteerAll(items);
            }}
          >
            <Text style={styles.steerButtonText}>Steer all ({items.length})</Text>
          </Pressable>
        ) : null}
      </View>
      <QueuedRows>
        {items.map((item) => (
          <QueuedFollowUpRow
            key={item.commandId}
            item={item}
            attachments={attachments?.[item.commandId]}
            attachmentPreviewUris={attachmentPreviewUris}
            expanded={Boolean(expandedById[item.commandId])}
            disabled={disabled || Boolean(activeEdit?.saving)}
            editState={activeEdit}
            onToggle={handleToggle}
            onSteer={onSteer}
            onCancel={onCancel}
            onEditStart={onEdit ? handleEditStart : undefined}
            onEditDraftChange={handleEditDraftChange}
            onEditSave={() => {
              void handleEditSave();
            }}
            onEditCancel={handleEditCancel}
          />
        ))}
      </QueuedRows>
    </View>
  );
});
