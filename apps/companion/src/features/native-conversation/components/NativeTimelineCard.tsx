import { type ComponentRef, memo, useMemo, useRef } from 'react';
import { Pressable, ScrollView, Text, View } from 'react-native';

import {
  type InteractiveCardReceipt,
  type InteractiveCardTarget,
  type InteractiveMediaItem,
  type NativeChatAttachmentRef,
  type NativeSessionPlan,
  type NativeSessionTool,
  type NativeTurnUsage,
  parseInteractiveCards,
  viewToggleField,
} from '@farmslot/protocol';
import {
  nativeCommandText,
  nativeEntryPreview,
  type NativeMessagePreview,
  nativeMessagePreview,
  nativeMessageToggleLabel,
  nativePlanStepMark,
  type NativeTimelineEntry,
  nativeToolDiffText,
  nativeToolDisclosureKey,
  nativeTurnUsageLabel,
} from '@farmslot/protocol/client-cache';

import { useViewChoice, useViewToggle } from '../../../components/view-state';
import type { ArtifactHttpHeaders } from '../../../lib/artifact-url';
import {
  isToolEntryInProgress,
  nativeToolLiveTail,
  summarizeToolDiffs,
} from '../../../lib/native-streaming-ui';
import type { NativeWorkspaceTarget } from '../../../lib/native-workspace-target';
import { NativeDiffView } from '../../native-files/NativeDiffView';
import { NativeMarkdown } from '../../native-files/NativeMarkdown';
import { NativeTurnChangesList } from '../../native-files/NativeTurnChanges';
import { nativeStyles as styles } from '../styles/native-conversation.styles';

import { type CompanionCardSubmitOutcome, NativeInteractiveCard } from './NativeInteractiveCard';
import { NativeCopyableCard, NativeCopyButton, NativeLinkedText } from './NativeMessageActions';
import { NativeMessageAttachments } from './NativeMessageAttachments';
import { NativeThinkingCard } from './NativeThinkingCard';

interface NativeTimelineCardProps {
  entry: NativeTimelineEntry;
  /** Called before the card opens or closes, so the conversation keeps the reader's place. */
  onDisclosure: () => void;
  /** A checklist starts showing its steps (`nativePlanOpen`). */
  planOpen?: boolean;
  /** Whether a `thinking` entry is actively streaming. */
  thinkingStreaming?: boolean;
  /** Resolved open state for a `thinking` entry. */
  thinkingOpen?: boolean;
  /** Manual toggle callback for a `thinking` entry. */
  onToggleThinking?: (entryKey: number, nextOpen: boolean) => void;
  /** Whether an unfinished tool entry belongs to a turn/session that is still live. */
  toolLive?: boolean;
  /** Whether tool disclosures default open (enabled in verbose display mode). */
  defaultToolExpanded?: boolean;
  /** Per-turn telemetry attached to the turn's assistant (or fallback status) entry. */
  turnUsage?: NativeTurnUsage;
  /** On the proposal Implement is offered on (`nativeImplementableKey`); gets the plan text. */
  onImplement?: (plan: string) => void;
  /** Implement is starting its session. */
  implementing?: boolean;
  /** The session's files, for file links; one object per session, so memo still holds. */
  workspace?: NativeWorkspaceTarget;
  /** Present when this account can read a turn's diffs. */
  turnDiffs?: NativeWorkspaceTarget;
  /** Local image preview URIs for attachments uploaded during this session. */
  attachmentPreviewUris?: Readonly<Record<string, string>>;
  /** True when a later user message or newer interactive card superseded cards in this entry. */
  supersededCard?: boolean;
  /** Whether the session currently accepts interactive card replies. */
  canSubmitCard?: boolean;
  /** Session-scoped key prefix so receipts stay isolated per conversation. */
  cardSessionScope?: string;
  /** Recorded operator receipts keyed by `${cardSessionScope}:${entry.key}:${cardIndex}`. */
  cardReceipts?: Readonly<Record<string, InteractiveCardReceipt>>;
  /** Submit a formatted interactive card reply back to the native session. */
  onSubmitCard?: (
    cardKey: string,
    replyText: string,
    summary: string,
  ) => Promise<CompanionCardSubmitOutcome> | CompanionCardSubmitOutcome;
  /** Locally dismiss an interactive card without sending a message. */
  onDismissCard?: (cardKey: string) => void;
  /** Navigate to a typed semantic Farmslot view target from an interactive card link. */
  onNavigateCard?: (target: InteractiveCardTarget) => void;
  /** Open a tapped media artifact item directly in the Companion artifact viewer. */
  onOpenMediaItem?: (item: InteractiveMediaItem) => void;
  /** Gateway URL for authenticated artifact media resolution inside interactive cards. */
  gatewayUrl?: string;
  /** Gateway HTTP auth headers for authenticated artifact media inside interactive cards. */
  artifactAuthHeaders?: ArtifactHttpHeaders;
}

/**
 * Memoized on its props, all identities or flags: an unchanged entry (`nativeTimeline` keeps it
 * the same object) with the same flags skips rendering while others stream in or the reader types.
 */
export const NativeTimelineCard = memo(function NativeTimelineCard({
  entry,
  onDisclosure,
  planOpen = true,
  thinkingStreaming = false,
  thinkingOpen = false,
  onToggleThinking,
  toolLive,
  defaultToolExpanded = false,
  turnUsage,
  onImplement,
  implementing = false,
  workspace,
  turnDiffs,
  attachmentPreviewUris,
  supersededCard = false,
  canSubmitCard = false,
  cardSessionScope = '',
  cardReceipts,
  onSubmitCard,
  onDismissCard,
  onNavigateCard,
  onOpenMediaItem,
  gatewayUrl,
  artifactAuthHeaders,
}: NativeTimelineCardProps) {
  const [expanded, setExpanded] = useViewChoice(
    entry.kind === 'tool'
      ? viewToggleField('messages', nativeToolDisclosureKey(entry.key), defaultToolExpanded)
      : viewToggleField('panels', `native-entry:${entry.key}`, entry.kind === 'plan' && planOpen),
  );
  const [raw, setRaw] = useViewToggle(`native-raw:${entry.key}`);
  const [diffExpanded, setDiffExpanded] = useViewToggle(`native-tool-diff:${entry.key}`);
  if (entry.kind === 'thinking') {
    return (
      <NativeThinkingCard
        entry={entry}
        streaming={thinkingStreaming}
        open={thinkingOpen}
        onToggle={(key, nextOpen) => {
          onDisclosure();
          onToggleThinking?.(key, nextOpen);
        }}
      />
    );
  }
  const toggle = () => {
    onDisclosure();
    setExpanded(!expanded);
  };
  const preview = nativeEntryPreview(entry);
  const command = nativeCommandText(entry.event.tool);
  const unfinishedTool = entry.kind === 'tool' && isToolEntryInProgress(entry);
  const effectiveToolLive = unfinishedTool && (toolLive ?? true);
  const toolTail = unfinishedTool
    ? nativeToolLiveTail(entry.event.tool, { live: effectiveToolLive })
    : undefined;
  const diffSummary =
    entry.kind === 'tool' ? summarizeToolDiffs(entry.event.tool?.diffs) : undefined;
  const showInlineDiffs = Boolean(diffSummary && (diffSummary.compact || diffExpanded));
  const telemetryLabel =
    entry.kind === 'assistant' || entry.kind === 'status'
      ? nativeTurnUsageLabel(turnUsage)
      : undefined;
  const plan = entry.event.plan;
  const roleLabel =
    entry.kind === 'user'
      ? 'You'
      : entry.kind === 'assistant'
        ? 'Assistant'
        : entry.kind === 'tool'
          ? 'Tool'
          : entry.kind === 'resolution'
            ? 'Request'
            : plan?.kind === 'proposal'
              ? 'Proposed plan'
              : plan
                ? 'Plan'
                : 'Status';
  if (!plan && entry.kind !== 'tool') {
    const hasFooter = (entry.kind === 'changes' && Boolean(entry.event.changes)) || telemetryLabel;
    return (
      <NativeCopyableCard
        // Keyed: a recycled cell never keeps another message's Copied state.
        key={entry.key}
        id={String(entry.key)}
        text={entry.text}
        roleLabel={roleLabel}
        testID={`companion-native-entry-${entry.key}`}
        isUser={entry.kind === 'user'}
        footer={
          hasFooter ? (
            <>
              {entry.kind === 'changes' && entry.event.changes ? (
                <NativeTurnChangesList
                  entryKey={String(entry.key)}
                  sequence={entry.event.sequence}
                  changes={entry.event.changes}
                  workspace={turnDiffs}
                  onDisclosure={onDisclosure}
                />
              ) : null}
              {telemetryLabel ? (
                <View testID="companion-native-turn-telemetry" style={styles.telemetryPill}>
                  <Text style={styles.telemetryText}>{telemetryLabel}</Text>
                </View>
              ) : null}
            </>
          ) : undefined
        }
      >
        {entry.kind === 'user' ? (
          <NativeMessageAttachments
            attachments={entry.event.attachments}
            previewUris={attachmentPreviewUris}
          />
        ) : null}
        {entry.text ? (
          entry.kind === 'assistant' ? (
            <NativeAssistantContent
              entryKey={entry.key}
              text={entry.text}
              preview={preview}
              workspace={workspace}
              onDisclosure={onDisclosure}
              supersededCard={supersededCard}
              canSubmitCard={canSubmitCard}
              cardSessionScope={cardSessionScope}
              cardReceipts={cardReceipts}
              onSubmitCard={onSubmitCard}
              onDismissCard={onDismissCard}
              onNavigateCard={onNavigateCard}
              onOpenMediaItem={onOpenMediaItem}
              gatewayUrl={gatewayUrl}
              artifactAuthHeaders={artifactAuthHeaders}
            />
          ) : (
            <NativeMessageText
              choiceId={String(entry.key)}
              text={entry.text}
              preview={preview}
              muted={entry.kind === 'status'}
              markdown={false}
              workspace={workspace}
              onDisclosure={onDisclosure}
            />
          )
        ) : null}
      </NativeCopyableCard>
    );
  }
  return (
    <View
      // Its event sequence: a proof finds a given entry's row on screen.
      testID={`companion-native-entry-${entry.key}`}
      style={styles.card}
    >
      <Text style={styles.cardRole}>{roleLabel}</Text>
      {plan ? (
        <NativePlanBody
          // A recycled list cell gets another entry: its copy state starts over.
          key={entry.key}
          choiceId={String(entry.key)}
          plan={plan}
          text={entry.text}
          preview={preview}
          open={expanded}
          onToggle={toggle}
          onDisclosure={onDisclosure}
          // A proposal's entry text is its plan.
          onImplement={onImplement ? () => onImplement(entry.text) : undefined}
          implementing={implementing}
          workspace={workspace}
        />
      ) : (
        <>
          <Pressable
            testID="companion-native-tool-toggle"
            accessibilityRole="button"
            accessibilityState={{ expanded }}
            onPress={toggle}
          >
            <Text style={styles.buttonText}>
              {entry.text} ·{' '}
              {entry.event.type === 'tool.started'
                ? effectiveToolLive
                  ? (entry.event.tool?.status ?? 'running')
                  : 'stopped'
                : (entry.event.tool?.status ?? 'completed')}
              {diffSummary ? ` · ${diffSummary.label}` : ''} · {expanded ? 'Hide' : 'Details'}
            </Text>
          </Pressable>
          {toolTail ? <NativeToolTailBox text={toolTail.text} live={effectiveToolLive} /> : null}
          {diffSummary && !diffSummary.compact ? (
            <Pressable
              testID="companion-native-tool-diff-toggle"
              accessibilityRole="button"
              accessibilityState={{ expanded: showInlineDiffs }}
              style={styles.messageToggle}
              onPress={() => {
                onDisclosure();
                setDiffExpanded(!diffExpanded);
              }}
            >
              <Text style={styles.buttonText}>
                {showInlineDiffs
                  ? 'Hide diff'
                  : diffSummary.totalLines !== undefined
                    ? `Show diff (${diffSummary.totalLines} lines) · ${diffSummary.label}`
                    : `Show diff · ${diffSummary.label}`}
              </Text>
            </Pressable>
          ) : null}
          {showInlineDiffs
            ? entry.event.tool?.diffs?.map((diff, index) => (
                <NativeDiffView
                  // Keyed by entry too: a recycled list cell must not keep another tool's diff state.
                  key={`${entry.key}:${diff.path}:${index}`}
                  title={diff.path}
                  diffText={nativeToolDiffText(diff)}
                  source="tool"
                  root={workspace?.cwd}
                  proof={
                    workspace
                      ? { sessionId: workspace.sessionId, key: `tool:${entry.key}:${index}` }
                      : undefined
                  }
                />
              ))
            : null}
          {expanded && command ? (
            <>
              <Text selectable style={styles.code}>
                {command}
              </Text>
              <NativeCopyButton
                id={`${entry.key}:command`}
                text={command}
                action="Copy command"
                testID="companion-native-copy-command"
              />
              <Pressable
                accessibilityRole="button"
                accessibilityState={{ expanded: raw }}
                style={styles.inlineAction}
                onPress={() => {
                  onDisclosure();
                  setRaw(!raw);
                }}
              >
                <Text style={styles.inlineActionText}>
                  {raw ? 'Hide raw input and output' : 'Raw input and output'}
                </Text>
              </Pressable>
            </>
          ) : null}
          {expanded && (!command || raw) ? (
            <NativeToolRaw id={`${entry.key}:raw`} tool={entry.event.tool} />
          ) : null}
        </>
      )}
    </View>
  );
});

/** Scrollable tail output box that keeps the newest lines pinned in view while streaming live. */
function NativeToolTailBox({ text, live }: { text: string; live: boolean }) {
  const scrollRef = useRef<ComponentRef<typeof ScrollView>>(null);
  return (
    <View
      testID={live ? 'companion-native-tool-live-tail' : 'companion-native-tool-output-tail'}
      style={[styles.liveTailBox, !live && styles.stoppedTailBox]}
    >
      <View style={styles.tailHeaderRow}>
        {live ? <View style={styles.thinkingPulse} /> : null}
        <Text style={styles.muted}>{live ? 'Live output' : 'Output'}</Text>
      </View>
      <ScrollView
        ref={scrollRef}
        nestedScrollEnabled
        style={styles.liveTailScroll}
        onContentSizeChange={() => {
          if (live) scrollRef.current?.scrollToEnd({ animated: false });
        }}
      >
        <Text selectable style={styles.code}>
          {text}
        </Text>
      </ScrollView>
    </View>
  );
}

/** A tool's raw input and output, with a copy of the same JSON. */
function NativeToolRaw({ id, tool }: { id: string; tool?: NativeSessionTool }) {
  const json = useMemo(() => JSON.stringify(tool, null, 2), [tool]);
  return (
    <>
      <ScrollView nestedScrollEnabled style={styles.detail}>
        <Text selectable style={styles.code}>
          {json}
        </Text>
      </ScrollView>
      <NativeCopyButton id={id} text={json} action="Copy raw" testID="companion-native-copy-raw" />
    </>
  );
}

/** A checklist's progress and steps, or a proposed plan with copy and implement actions. */
function NativePlanBody({
  choiceId,
  plan,
  text,
  preview,
  open,
  onToggle,
  onDisclosure,
  onImplement,
  implementing,
  workspace,
}: {
  choiceId: string;
  plan: NativeSessionPlan;
  text: string;
  preview?: NativeMessagePreview;
  open: boolean;
  onToggle: () => void;
  onDisclosure: () => void;
  onImplement?: () => void;
  implementing?: boolean;
  workspace?: NativeWorkspaceTarget;
}) {
  if (plan.kind === 'proposal')
    return (
      <>
        <NativeMessageText
          choiceId={choiceId}
          text={text}
          preview={preview}
          markdown
          workspace={workspace}
          onDisclosure={onDisclosure}
        />
        <NativeCopyButton
          id={choiceId}
          text={plan.text}
          action="Copy plan"
          testID="companion-native-plan-copy"
        />
        {onImplement ? (
          <Pressable
            testID="companion-native-plan-implement"
            accessibilityRole="button"
            accessibilityState={{ disabled: implementing }}
            disabled={implementing}
            style={styles.messageToggle}
            onPress={onImplement}
          >
            <Text style={styles.buttonText}>{implementing ? 'Implementing…' : 'Implement'}</Text>
          </Pressable>
        ) : null}
      </>
    );
  return (
    <>
      <Pressable
        testID="companion-native-plan-toggle"
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        style={styles.messageToggle}
        onPress={onToggle}
      >
        <Text style={styles.buttonText}>
          {text} · {open ? 'Hide' : 'Steps'}
        </Text>
      </Pressable>
      {open ? (
        <>
          {plan.text ? <Text style={styles.text}>{plan.text}</Text> : null}
          {plan.steps.map((step, index) => (
            <Text
              key={`${index}:${step.text}`}
              selectable
              style={step.status === 'completed' ? styles.muted : styles.text}
            >
              {nativePlanStepMark(step.status)} {step.text}
            </Text>
          ))}
          <NativeCopyButton
            id={choiceId}
            text={[
              plan.text,
              ...plan.steps.map((step) => `${nativePlanStepMark(step.status)} ${step.text}`),
            ]
              .filter(Boolean)
              .join('\n')}
            action="Copy plan"
            testID="companion-native-plan-copy"
          />
        </>
      ) : null}
    </>
  );
}

/** A message sent from here that the conversation does not show yet, with its delivery state. */
export function NativePendingMessageCard({
  text,
  attachments,
  attachmentPreviewUris,
  delivery,
  onDisclosure,
  steer,
  edit,
}: {
  text: string;
  attachments?: readonly NativeChatAttachmentRef[];
  attachmentPreviewUris?: Readonly<Record<string, string>>;
  delivery: string;
  onDisclosure: () => void;
  /** Interrupt the active turn so this already-queued message sends next. */
  steer?: { disabled: boolean; onPress: () => void };
  /** A queued message the host can still remove: Edit takes it back into the composer. */
  edit?: { disabled: boolean; onPress: () => void };
}) {
  return (
    <NativeCopyableCard
      id="pending"
      text={text}
      roleLabel={`You · ${delivery}`}
      testID="companion-native-pending-message"
      isUser
      footer={
        steer || edit ? (
          <View style={styles.pendingActionRow}>
            {steer ? (
              <Pressable
                testID="companion-native-queued-steer"
                accessibilityRole="button"
                accessibilityLabel="Steer"
                accessibilityHint="Interrupts the current turn and sends this message"
                accessibilityState={{ disabled: steer.disabled }}
                disabled={steer.disabled}
                style={[styles.inlineAction, steer.disabled && styles.disabled]}
                onPress={steer.onPress}
              >
                <Text style={styles.inlineActionText}>Steer</Text>
              </Pressable>
            ) : null}
            {edit ? (
              <Pressable
                testID="companion-native-edit"
                accessibilityRole="button"
                accessibilityState={{ disabled: edit.disabled }}
                disabled={edit.disabled}
                style={[styles.inlineAction, edit.disabled && styles.disabled]}
                onPress={edit.onPress}
              >
                <Text style={styles.inlineActionText}>Edit</Text>
              </Pressable>
            ) : null}
          </View>
        ) : undefined
      }
    >
      <NativeMessageAttachments attachments={attachments} previewUris={attachmentPreviewUris} />
      {text ? (
        <NativeMessageText
          text={text}
          preview={nativeMessagePreview(text)}
          onDisclosure={onDisclosure}
        />
      ) : null}
    </NativeCopyableCard>
  );
}

function NativeAssistantContent({
  entryKey,
  text,
  preview,
  workspace,
  onDisclosure,
  supersededCard,
  canSubmitCard,
  cardSessionScope,
  cardReceipts,
  onSubmitCard,
  onDismissCard,
  onNavigateCard,
  onOpenMediaItem,
  gatewayUrl,
  artifactAuthHeaders,
}: {
  entryKey: number;
  text: string;
  preview?: NativeMessagePreview;
  workspace?: NativeWorkspaceTarget;
  onDisclosure: () => void;
  supersededCard: boolean;
  canSubmitCard: boolean;
  cardSessionScope: string;
  cardReceipts?: Readonly<Record<string, InteractiveCardReceipt>>;
  onSubmitCard?: (
    cardKey: string,
    replyText: string,
    summary: string,
  ) => Promise<CompanionCardSubmitOutcome> | CompanionCardSubmitOutcome;
  onDismissCard?: (cardKey: string) => void;
  onNavigateCard?: (target: InteractiveCardTarget) => void;
  onOpenMediaItem?: (item: InteractiveMediaItem) => void;
  gatewayUrl?: string;
  artifactAuthHeaders?: ArtifactHttpHeaders;
}) {
  const segments = useMemo(() => parseInteractiveCards(text), [text]);
  if (!segments.some((segment) => segment.type === 'card')) {
    return (
      <NativeMessageText
        choiceId={String(entryKey)}
        text={text}
        preview={preview}
        markdown
        workspace={workspace}
        onDisclosure={onDisclosure}
      />
    );
  }
  const keyPrefix = cardSessionScope ? `${cardSessionScope}:${entryKey}` : String(entryKey);
  return (
    <>
      {segments.map((segment, segIndex) => {
        if (segment.type === 'markdown') {
          return (
            <NativeMarkdown
              key={`${entryKey}:md:${segIndex}`}
              text={segment.text}
              entryKey={`${entryKey}:md:${segIndex}`}
              workspace={workspace}
            />
          );
        }
        const cardKey = `${keyPrefix}:${segment.index}`;
        return (
          <NativeInteractiveCard
            key={cardKey}
            card={segment.card}
            cardKey={cardKey}
            disabled={!canSubmitCard}
            superseded={supersededCard}
            receipt={cardReceipts?.[cardKey]}
            onSubmitReply={
              onSubmitCard
                ? (replyText, summary) => onSubmitCard(cardKey, replyText, summary)
                : undefined
            }
            onDismiss={onDismissCard ? () => onDismissCard(cardKey) : undefined}
            onNavigate={onNavigateCard}
            onOpenMediaItem={onOpenMediaItem}
            gatewayUrl={gatewayUrl}
            artifactAuthHeaders={artifactAuthHeaders}
          />
        );
      })}
    </>
  );
}

function NativeMessageText({
  choiceId = 'pending',
  text,
  preview,
  muted = false,
  markdown = false,
  workspace,
  onDisclosure,
}: {
  choiceId?: string;
  text: string;
  preview?: NativeMessagePreview;
  muted?: boolean;
  /** The whole text is markdown; a collapsed preview stays plain. */
  markdown?: boolean;
  workspace?: NativeWorkspaceTarget;
  onDisclosure: () => void;
}) {
  const [expanded, setExpanded] = useViewToggle(`native-text:${choiceId}`);
  const whole = !preview || expanded;
  return (
    <>
      {markdown && whole ? (
        // Keyed: a recycled cell must not keep another message's parsed links.
        <NativeMarkdown key={choiceId} text={text} entryKey={choiceId} workspace={workspace} />
      ) : preview && !expanded ? (
        // A preview may end inside an address: it stays plain until the whole text shows.
        <Text selectable style={muted ? styles.muted : styles.text}>
          {preview.text}
        </Text>
      ) : (
        <NativeLinkedText text={text} style={muted ? styles.muted : styles.text} />
      )}
      {preview ? (
        <Pressable
          testID="companion-native-message-toggle"
          accessibilityRole="button"
          accessibilityState={{ expanded }}
          style={styles.messageToggle}
          onPress={() => {
            onDisclosure();
            setExpanded(!expanded);
          }}
        >
          <Text style={styles.buttonText}>{nativeMessageToggleLabel(preview, expanded)}</Text>
        </Pressable>
      ) : null}
    </>
  );
}
