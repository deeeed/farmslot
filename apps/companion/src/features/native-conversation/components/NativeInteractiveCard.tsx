import { useEffect, useMemo, useRef, useState } from 'react';
import { Pressable, StyleSheet, Text, TextInput, View } from 'react-native';

import {
  deriveInteractiveCardPhase,
  type FlowType,
  formatChoiceCardReply,
  formatDispatchCardReply,
  type InteractiveCardLink,
  type InteractiveCardReceipt,
  type InteractiveCardTarget,
  type InteractiveChoiceCard,
  type InteractiveChoiceQuestion,
  type InteractiveDispatchCard,
  type InteractiveDispatchSelection,
  type NativeInteractiveCard,
  resolveCompanionCardTarget,
} from '@farmslot/protocol';
import {
  defaultModelForRunner,
  type ReviewDispatchCatalog,
  ReviewDispatchViewModel,
} from '@farmslot/review-dispatch';

import { colors, fonts, radii, spacing } from '../../../lib/theme';
import { ReviewDispatchPicker } from '../../review-dispatch/ReviewDispatchPicker';

const FLOW_TYPES: readonly FlowType[] = [
  'fix-bug',
  'review-pr',
  'dev',
  'qa',
  'pr-complete',
  'update-branch',
];

function summarizeChoiceAnswers(
  card: InteractiveChoiceCard,
  answers: ReadonlyMap<string, readonly string[]>,
): string {
  const parts: string[] = [];
  for (const question of card.questions) {
    const picked = (answers.get(question.id) ?? []).map((item) => item.trim()).filter(Boolean);
    if (picked.length > 0) parts.push(picked.join(', '));
  }
  return parts.join(' · ') || 'Submitted';
}

function summarizeDispatchSelection(selection: InteractiveDispatchSelection): string {
  const parts = [
    selection.project?.trim(),
    selection.task?.trim(),
    selection.flow?.trim(),
    [selection.runner?.trim(), selection.model?.trim(), selection.effort?.trim()]
      .filter(Boolean)
      .join(' / '),
    selection.slot?.trim() || selection.machine?.trim(),
  ].filter(Boolean);
  return parts.join(' · ') || 'Confirmed defaults';
}

function createSeededDispatchPicker(
  card: InteractiveDispatchCard,
  catalog?: ReviewDispatchCatalog,
): ReviewDispatchViewModel {
  const picker = new ReviewDispatchViewModel({
    context: { allowedActions: ['chat'] },
    ...(catalog ? { catalog } : {}),
  });
  const row = picker.rows[0];
  if (!row) return picker;

  const requestedRunner = card.runner?.trim();
  if (requestedRunner && picker.catalog.runners.some((entry) => entry.id === requestedRunner)) {
    try {
      picker.setRunner(row.id, requestedRunner);
    } catch {
      // Keep default runner when catalog rejects the hint.
    }
  }
  const requestedModel = card.model?.trim();
  if (requestedModel) {
    try {
      picker.setModel(row.id, requestedModel);
    } catch {
      // Keep runner default model.
    }
  }
  const requestedEffort = card.effort?.trim();
  if (
    requestedEffort &&
    picker.effortChoices(row.id).some((choice) => choice.value === requestedEffort)
  ) {
    try {
      picker.setEffort(row.id, requestedEffort);
    } catch {
      // Keep default effort.
    }
  }
  return picker;
}

export type CompanionCardSubmitOutcome =
  | boolean
  | { status: 'submitted' }
  | { status: 'queued'; commandId: string }
  | { status: 'failed' };

export interface NativeInteractiveCardProps {
  card: NativeInteractiveCard;
  cardKey: string;
  disabled?: boolean;
  superseded?: boolean;
  receipt?: InteractiveCardReceipt;
  modelCatalog?: ReviewDispatchCatalog;
  discoverModels?: boolean;
  onSubmitReply?: (
    replyText: string,
    summary: string,
  ) => Promise<CompanionCardSubmitOutcome> | CompanionCardSubmitOutcome;
  onDismiss?: () => void;
  onNavigate?: (target: InteractiveCardTarget) => void;
}

export function NativeInteractiveCard({
  card,
  cardKey,
  disabled = false,
  superseded = false,
  receipt,
  modelCatalog,
  discoverModels = true,
  onSubmitReply,
  onDismiss,
  onNavigate,
}: NativeInteractiveCardProps) {
  const [localReceipt, setLocalReceipt] = useState<InteractiveCardReceipt>();
  const [selectedOptions, setSelectedOptions] = useState<Map<string, string[]>>(() => new Map());
  const [customInputs, setCustomInputs] = useState<Map<string, string>>(() => new Map());
  const [project, setProject] = useState(card.kind === 'dispatch' ? (card.project ?? '') : '');
  const [task, setTask] = useState(card.kind === 'dispatch' ? (card.task ?? '') : '');
  const [flow, setFlow] = useState(card.kind === 'dispatch' ? (card.flow ?? '') : '');
  const [machine, setMachine] = useState(card.kind === 'dispatch' ? (card.machine ?? '') : '');
  const [slot, setSlot] = useState(card.kind === 'dispatch' ? (card.slot ?? '') : '');
  const [, setPickerTick] = useState(0);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');

  const cardSignature = useMemo(() => JSON.stringify(card), [card]);
  const cardIdentity = `${cardKey}::${cardSignature}`;
  const cardRef = useRef(card);
  cardRef.current = card;

  const mountedIdentityRef = useRef<string | null>(cardIdentity);
  mountedIdentityRef.current = cardIdentity;
  useEffect(() => {
    mountedIdentityRef.current = cardIdentity;
    return () => {
      mountedIdentityRef.current = null;
    };
  }, [cardIdentity]);

  const seededIdentityRef = useRef(cardIdentity);
  useEffect(() => {
    if (seededIdentityRef.current === cardIdentity) return;
    seededIdentityRef.current = cardIdentity;
    const currentCard = cardRef.current;
    setLocalReceipt(undefined);
    setSelectedOptions(new Map());
    setCustomInputs(new Map());
    setProject(currentCard.kind === 'dispatch' ? (currentCard.project ?? '') : '');
    setTask(currentCard.kind === 'dispatch' ? (currentCard.task ?? '') : '');
    setFlow(currentCard.kind === 'dispatch' ? (currentCard.flow ?? '') : '');
    setMachine(currentCard.kind === 'dispatch' ? (currentCard.machine ?? '') : '');
    setSlot(currentCard.kind === 'dispatch' ? (currentCard.slot ?? '') : '');
    setSubmitting(false);
    setError('');
  }, [cardIdentity]);

  const previousReceiptPhaseRef = useRef(receipt?.phase);
  useEffect(() => {
    if (previousReceiptPhaseRef.current === 'queued' && !receipt) {
      setLocalReceipt((current) => (current?.phase === 'queued' ? undefined : current));
    }
    previousReceiptPhaseRef.current = receipt?.phase;
  }, [receipt]);

  const dispatchPicker = useMemo(() => {
    const currentCard = cardRef.current;
    return currentCard.kind === 'dispatch'
      ? createSeededDispatchPicker(currentCard, modelCatalog)
      : undefined;
  }, [cardIdentity, modelCatalog]);

  const effectiveReceipt = receipt ?? localReceipt;
  const phase = deriveInteractiveCardPhase({
    receipt: effectiveReceipt,
    superseded,
  });
  const locked = phase !== 'open' || disabled || submitting;

  const handleDismiss = () => {
    if (phase !== 'open' || submitting) return;
    setLocalReceipt({ phase: 'dismissed' });
    setError('');
    onDismiss?.();
  };

  const emitReply = async (replyText: string, summary: string) => {
    if (locked) return;
    const originIdentity = cardIdentity;
    setSubmitting(true);
    setError('');
    try {
      let nextReceipt: InteractiveCardReceipt = { phase: 'submitted', summary };
      if (onSubmitReply) {
        const outcome = await onSubmitReply(replyText, summary);
        if (mountedIdentityRef.current !== originIdentity) return;
        if (outcome === false || (typeof outcome === 'object' && outcome.status === 'failed')) {
          setError('Could not send selection. Check session status and try again.');
          return;
        }
        if (typeof outcome === 'object' && outcome.status === 'queued') {
          nextReceipt = { phase: 'queued', commandId: outcome.commandId, summary };
        }
      }
      if (mountedIdentityRef.current !== originIdentity) return;
      setLocalReceipt(nextReceipt);
    } catch (cause) {
      if (mountedIdentityRef.current === originIdentity) {
        setError(cause instanceof Error ? cause.message : String(cause));
      }
    } finally {
      if (mountedIdentityRef.current === originIdentity) {
        setSubmitting(false);
      }
    }
  };

  if (phase === 'queued' && effectiveReceipt?.phase === 'queued') {
    return (
      <View
        style={[cardStyles.container, cardStyles.compactQueued]}
        testID={`companion-interactive-card-queued-${cardKey}`}
      >
        <View style={cardStyles.headerRow}>
          <View style={cardStyles.pillWarn}>
            <Text style={cardStyles.pillWarnText}>QUEUED</Text>
          </View>
          <Text style={cardStyles.compactTitle}>{card.title}</Text>
        </View>
        <Text style={cardStyles.summaryText}>{effectiveReceipt.summary}</Text>
        <Text style={cardStyles.mutedText}>Queued for next turn boundary</Text>
      </View>
    );
  }

  if (phase === 'submitted' && effectiveReceipt?.phase === 'submitted') {
    return (
      <View
        style={[cardStyles.container, cardStyles.compactSubmitted]}
        testID={`companion-interactive-card-submitted-${cardKey}`}
      >
        <View style={cardStyles.headerRow}>
          <View style={cardStyles.pillOk}>
            <Text style={cardStyles.pillOkText}>SENT</Text>
          </View>
          <Text style={cardStyles.compactTitle}>{card.title}</Text>
        </View>
        <Text style={cardStyles.summaryText}>{effectiveReceipt.summary}</Text>
      </View>
    );
  }

  if (phase === 'dispatching' && effectiveReceipt?.phase === 'dispatching') {
    return (
      <View
        style={[cardStyles.container, cardStyles.compactQueued]}
        testID={`companion-interactive-card-dispatching-${cardKey}`}
      >
        <View style={cardStyles.headerRow}>
          <View style={cardStyles.pillWarn}>
            <Text style={cardStyles.pillWarnText}>DISPATCHING…</Text>
          </View>
          <Text style={cardStyles.compactTitle}>{card.title}</Text>
        </View>
        <Text style={cardStyles.summaryText}>{effectiveReceipt.summary}</Text>
        <Text style={cardStyles.mutedText}>Creating run — waiting for gateway confirmation…</Text>
      </View>
    );
  }

  if (phase === 'dispatch-uncertain' && effectiveReceipt?.phase === 'dispatch-uncertain') {
    return (
      <View
        style={[cardStyles.container, cardStyles.compactQueued]}
        testID={`companion-interactive-card-dispatch-uncertain-${cardKey}`}
      >
        <View style={cardStyles.headerRow}>
          <View style={cardStyles.pillWarn}>
            <Text style={cardStyles.pillWarnText}>STATUS UNKNOWN</Text>
          </View>
          <Text style={cardStyles.compactTitle}>{card.title}</Text>
        </View>
        <Text style={cardStyles.summaryText}>{effectiveReceipt.summary}</Text>
        <Text style={cardStyles.mutedText}>
          {effectiveReceipt.message ?? 'Dispatch status unknown — check Runs before retrying'}
        </Text>
      </View>
    );
  }

  if (phase === 'dispatched' && effectiveReceipt?.phase === 'dispatched') {
    return (
      <View
        style={[cardStyles.container, cardStyles.compactSubmitted]}
        testID={`companion-interactive-card-dispatched-${cardKey}`}
      >
        <View style={cardStyles.headerRow}>
          <View style={cardStyles.pillOk}>
            <Text style={cardStyles.pillOkText}>DISPATCHED</Text>
          </View>
          <Text style={cardStyles.compactTitle}>
            {card.title} · {effectiveReceipt.runId}
          </Text>
        </View>
        <Text style={cardStyles.summaryText}>{effectiveReceipt.summary}</Text>
      </View>
    );
  }

  if (phase === 'dismissed') {
    return (
      <View
        style={[cardStyles.container, cardStyles.compactMuted]}
        testID={`companion-interactive-card-dismissed-${cardKey}`}
      >
        <View style={cardStyles.headerRow}>
          <View style={cardStyles.pillMuted}>
            <Text style={cardStyles.pillMutedText}>DISMISSED</Text>
          </View>
          <Text style={cardStyles.compactTitle}>{card.title}</Text>
        </View>
      </View>
    );
  }

  if (phase === 'replaced') {
    return (
      <View
        style={[cardStyles.container, cardStyles.compactMuted]}
        testID={`companion-interactive-card-replaced-${cardKey}`}
      >
        <View style={cardStyles.headerRow}>
          <View style={cardStyles.pillMuted}>
            <Text style={cardStyles.pillMutedText}>REPLACED</Text>
          </View>
          <Text style={cardStyles.compactTitle}>{card.title}</Text>
        </View>
        <Text style={cardStyles.mutedText}>Superseded by a newer turn</Text>
      </View>
    );
  }

  const renderLinks = (links?: readonly InteractiveCardLink[]) => {
    if (!links?.length) return null;
    return (
      <View style={cardStyles.linkList} testID={`companion-interactive-links-${cardKey}`}>
        {links.map((link, index) => {
          const resolved = resolveCompanionCardTarget(link.target);
          return (
            <Pressable
              key={`${link.label}:${index}`}
              testID={`companion-interactive-link-${cardKey}-${index}`}
              accessibilityRole="link"
              accessibilityHint={resolved.pathname}
              style={cardStyles.linkCard}
              onPress={() => onNavigate?.(link.target)}
            >
              <View style={cardStyles.linkBody}>
                <Text style={cardStyles.linkLabel}>{link.label}</Text>
                {link.description ? (
                  <Text style={cardStyles.optionDesc}>{link.description}</Text>
                ) : null}
              </View>
              <Text style={cardStyles.linkArrow}>→</Text>
            </Pressable>
          );
        })}
      </View>
    );
  };

  if (card.kind === 'navigate') {
    return (
      <View style={cardStyles.container} testID={`companion-interactive-card-${cardKey}`}>
        <View style={cardStyles.headerRow}>
          <View style={cardStyles.pillAccent}>
            <Text style={cardStyles.pillAccentText}>NAVIGATE</Text>
          </View>
        </View>
        <Text style={cardStyles.title}>{card.title}</Text>
        {card.detail ? <Text style={cardStyles.detail}>{card.detail}</Text> : null}
        {renderLinks(card.links)}
        <View style={cardStyles.actionsRow}>
          <Pressable
            testID={`companion-interactive-dismiss-${cardKey}`}
            accessibilityRole="button"
            style={cardStyles.ghostButton}
            onPress={handleDismiss}
          >
            <Text style={cardStyles.ghostButtonText}>Dismiss</Text>
          </Pressable>
        </View>
      </View>
    );
  }

  if (card.kind === 'choice') {
    const resolvedAnswers = (q: InteractiveChoiceQuestion): string[] => {
      const custom = (customInputs.get(q.id) ?? '').trim();
      const picked = selectedOptions.get(q.id) ?? [];
      if (q.multiSelect) {
        const merged = [...picked];
        if (custom && !merged.includes(custom)) merged.push(custom);
        return merged;
      }
      return custom ? [custom] : picked;
    };
    const allAnswered = card.questions.every((q) => resolvedAnswers(q).length > 0);
    return (
      <View style={cardStyles.container} testID={`companion-interactive-card-${cardKey}`}>
        <View style={cardStyles.headerRow}>
          <View style={cardStyles.pillAccent}>
            <Text style={cardStyles.pillAccentText}>CHOICE</Text>
          </View>
        </View>
        <Text style={cardStyles.title}>{card.title}</Text>
        {card.detail ? <Text style={cardStyles.detail}>{card.detail}</Text> : null}

        {card.questions.map((question, qIndex) => {
          const picked = selectedOptions.get(question.id) ?? [];
          return (
            <View key={question.id} style={cardStyles.questionBlock}>
              <Text style={cardStyles.questionPrompt}>{question.prompt}</Text>
              {question.options.map((option) => {
                const selected = picked.includes(option.label);
                return (
                  <Pressable
                    key={option.label}
                    testID={`companion-interactive-option-${cardKey}-${qIndex}-${option.label}`}
                    disabled={locked}
                    accessibilityRole="button"
                    accessibilityState={{ selected, disabled: locked }}
                    style={[
                      cardStyles.optionCard,
                      selected && cardStyles.optionCardSelected,
                      locked && cardStyles.disabled,
                    ]}
                    onPress={() => {
                      setSelectedOptions((current) => {
                        const next = new Map(current);
                        const prev = next.get(question.id) ?? [];
                        next.set(
                          question.id,
                          question.multiSelect
                            ? selected
                              ? prev.filter((value) => value !== option.label)
                              : [...prev, option.label]
                            : [option.label],
                        );
                        return next;
                      });
                      if (!question.multiSelect && customInputs.get(question.id)) {
                        setCustomInputs((current) => {
                          const next = new Map(current);
                          next.delete(question.id);
                          return next;
                        });
                      }
                      setError('');
                    }}
                  >
                    <View style={cardStyles.optionTopRow}>
                      <Text style={cardStyles.optionLabel}>{option.label}</Text>
                      {option.recommended ? (
                        <View style={cardStyles.pillOk}>
                          <Text style={cardStyles.pillOkText}>Recommended</Text>
                        </View>
                      ) : null}
                      {option.badge ? (
                        <View style={cardStyles.pillMuted}>
                          <Text style={cardStyles.pillMutedText}>{option.badge}</Text>
                        </View>
                      ) : null}
                    </View>
                    {option.description ? (
                      <Text style={cardStyles.optionDesc}>{option.description}</Text>
                    ) : null}
                  </Pressable>
                );
              })}
              {question.allowCustom !== false ? (
                <TextInput
                  testID={`companion-interactive-custom-${cardKey}-${qIndex}`}
                  accessibilityLabel={`Custom answer: ${question.prompt}`}
                  placeholder="Or type a custom answer…"
                  placeholderTextColor={colors.textMuted}
                  editable={!locked}
                  style={[cardStyles.input, locked && cardStyles.disabled]}
                  value={customInputs.get(question.id) ?? ''}
                  onChangeText={(value) => {
                    setCustomInputs((current) => {
                      const next = new Map(current);
                      next.set(question.id, value);
                      return next;
                    });
                    if (!question.multiSelect && value.trim()) {
                      setSelectedOptions((current) => {
                        const next = new Map(current);
                        next.delete(question.id);
                        return next;
                      });
                    }
                    setError('');
                  }}
                />
              ) : null}
            </View>
          );
        })}

        {renderLinks(card.links)}

        {error ? <Text style={cardStyles.errorText}>{error}</Text> : null}

        <View style={cardStyles.actionsRow}>
          <Pressable
            testID={`companion-interactive-submit-${cardKey}`}
            accessibilityRole="button"
            disabled={locked || !allAnswered}
            style={[cardStyles.primaryButton, (locked || !allAnswered) && cardStyles.disabled]}
            onPress={() => {
              const answers = new Map(
                card.questions.map((question) => [question.id, resolvedAnswers(question)] as const),
              );
              void emitReply(
                formatChoiceCardReply(card, answers),
                summarizeChoiceAnswers(card, answers),
              );
            }}
          >
            <Text style={cardStyles.primaryButtonText}>
              {submitting ? 'Sending…' : (card.submitLabel ?? 'Send selection')}
            </Text>
          </Pressable>
          <Pressable
            testID={`companion-interactive-dismiss-${cardKey}`}
            accessibilityRole="button"
            disabled={submitting}
            style={[cardStyles.ghostButton, submitting && cardStyles.disabled]}
            onPress={handleDismiss}
          >
            <Text style={cardStyles.ghostButtonText}>Dismiss</Text>
          </Pressable>
        </View>
      </View>
    );
  }

  // Dispatch card
  const currentSelection = (): InteractiveDispatchSelection => {
    const selection = dispatchPicker?.selection;
    const runner = selection?.runner;
    const model =
      selection?.model ??
      (runner && dispatchPicker
        ? defaultModelForRunner(runner, dispatchPicker.catalog)
        : undefined) ??
      undefined;
    const effort = selection?.effort ?? undefined;
    return {
      ...(project.trim() ? { project: project.trim() } : {}),
      ...(task.trim() ? { task: task.trim() } : {}),
      ...(flow.trim() ? { flow: flow.trim() } : {}),
      ...(machine.trim() ? { machine: machine.trim() } : {}),
      ...(slot.trim() ? { slot: slot.trim() } : {}),
      ...(runner ? { runner } : {}),
      ...(model ? { model } : {}),
      ...(effort ? { effort } : {}),
    };
  };

  return (
    <View style={cardStyles.container} testID={`companion-interactive-card-${cardKey}`}>
      <View style={cardStyles.headerRow}>
        <View style={cardStyles.pillAccent}>
          <Text style={cardStyles.pillAccentText}>DISPATCH</Text>
        </View>
      </View>
      <Text style={cardStyles.title}>{card.title}</Text>
      {card.detail ? <Text style={cardStyles.detail}>{card.detail}</Text> : null}

      <View style={cardStyles.field}>
        <Text style={cardStyles.fieldLabel}>Project</Text>
        <TextInput
          testID={`companion-interactive-project-${cardKey}`}
          placeholder="e.g. farmslot-farm"
          placeholderTextColor={colors.textMuted}
          editable={!locked}
          autoCapitalize="none"
          autoCorrect={false}
          style={[cardStyles.input, locked && cardStyles.disabled]}
          value={project}
          onChangeText={(value) => {
            setProject(value);
            setError('');
          }}
        />
      </View>

      <View style={cardStyles.field}>
        <Text style={cardStyles.fieldLabel}>Task / Ticket / PR</Text>
        <TextInput
          testID={`companion-interactive-task-${cardKey}`}
          placeholder="Ticket ID, PR #123, or task summary"
          placeholderTextColor={colors.textMuted}
          editable={!locked}
          style={[cardStyles.input, locked && cardStyles.disabled]}
          value={task}
          onChangeText={(value) => {
            setTask(value);
            setError('');
          }}
        />
      </View>

      <View style={cardStyles.field}>
        <Text style={cardStyles.fieldLabel}>Flow</Text>
        <View style={cardStyles.chipRow}>
          {FLOW_TYPES.map((flowOption) => {
            const selected = flow === flowOption;
            return (
              <Pressable
                key={flowOption}
                testID={`companion-interactive-flow-${cardKey}-${flowOption}`}
                disabled={locked}
                accessibilityRole="button"
                accessibilityState={{ selected, disabled: locked }}
                style={[
                  cardStyles.chip,
                  selected && cardStyles.chipSelected,
                  locked && cardStyles.disabled,
                ]}
                onPress={() => {
                  setFlow(selected ? '' : flowOption);
                  setError('');
                }}
              >
                <Text style={[cardStyles.chipText, selected && cardStyles.chipTextSelected]}>
                  {flowOption}
                </Text>
              </Pressable>
            );
          })}
        </View>
      </View>

      <View style={cardStyles.targetRow}>
        <View style={cardStyles.targetField}>
          <Text style={cardStyles.fieldLabel}>Machine</Text>
          <TextInput
            testID={`companion-interactive-machine-${cardKey}`}
            placeholder="Any"
            placeholderTextColor={colors.textMuted}
            editable={!locked}
            autoCapitalize="none"
            autoCorrect={false}
            style={[cardStyles.input, locked && cardStyles.disabled]}
            value={machine}
            onChangeText={(value) => {
              setMachine(value);
              setError('');
            }}
          />
        </View>
        <View style={cardStyles.targetField}>
          <Text style={cardStyles.fieldLabel}>Slot</Text>
          <TextInput
            testID={`companion-interactive-slot-${cardKey}`}
            placeholder="Auto"
            placeholderTextColor={colors.textMuted}
            editable={!locked}
            autoCapitalize="none"
            autoCorrect={false}
            style={[cardStyles.input, locked && cardStyles.disabled]}
            value={slot}
            onChangeText={(value) => {
              setSlot(value);
              setError('');
            }}
          />
        </View>
      </View>

      {dispatchPicker ? (
        <View style={cardStyles.pickerContainer}>
          <ReviewDispatchPicker
            model={dispatchPicker}
            review={false}
            disabled={locked}
            discover={discoverModels}
            testID={`companion-interactive-dispatch-picker-${cardKey}`}
            onChange={() => setPickerTick((tick) => tick + 1)}
          />
        </View>
      ) : null}

      {renderLinks(card.links)}

      {error ? <Text style={cardStyles.errorText}>{error}</Text> : null}

      <View style={cardStyles.actionsRow}>
        <Pressable
          testID={`companion-interactive-confirm-${cardKey}`}
          accessibilityRole="button"
          disabled={locked}
          style={[cardStyles.primaryButton, locked && cardStyles.disabled]}
          onPress={() => {
            const selection = currentSelection();
            void emitReply(
              formatDispatchCardReply(card, selection),
              summarizeDispatchSelection(selection),
            );
          }}
        >
          <Text style={cardStyles.primaryButtonText}>
            {submitting ? 'Sending…' : (card.submitLabel ?? 'Confirm in chat')}
          </Text>
        </Pressable>
        <Pressable
          testID={`companion-interactive-dismiss-${cardKey}`}
          accessibilityRole="button"
          disabled={submitting}
          style={[cardStyles.ghostButton, submitting && cardStyles.disabled]}
          onPress={handleDismiss}
        >
          <Text style={cardStyles.ghostButtonText}>Dismiss</Text>
        </Pressable>
      </View>
    </View>
  );
}

const cardStyles = StyleSheet.create({
  container: {
    marginVertical: spacing.xs,
    padding: spacing.md,
    borderRadius: radii.lg,
    borderWidth: 1,
    borderColor: colors.bgCardHover,
    backgroundColor: colors.bgSurface,
    gap: spacing.sm,
  },
  compactSubmitted: {
    borderColor: colors.accent,
    backgroundColor: colors.bgCard,
    paddingVertical: spacing.sm,
    gap: spacing.xs,
  },
  compactQueued: {
    borderColor: colors.statusWarn,
    backgroundColor: colors.bgCard,
    paddingVertical: spacing.sm,
    gap: spacing.xs,
  },
  compactMuted: {
    borderColor: colors.bgCardHover,
    backgroundColor: colors.bgSurface,
    opacity: 0.78,
    paddingVertical: spacing.sm,
    gap: spacing.xs,
  },
  headerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: spacing.xs,
  },
  pillAccent: {
    paddingHorizontal: spacing.sm,
    paddingVertical: 2,
    borderRadius: 999,
    backgroundColor: colors.bgCardHover,
    borderWidth: 1,
    borderColor: colors.accent,
  },
  pillAccentText: {
    color: colors.accent,
    fontSize: 10,
    fontWeight: '700',
  },
  pillOk: {
    paddingHorizontal: spacing.sm,
    paddingVertical: 2,
    borderRadius: 999,
    backgroundColor: colors.bgCardHover,
    borderWidth: 1,
    borderColor: colors.statusOk,
  },
  pillOkText: {
    color: colors.statusOk,
    fontSize: 10,
    fontWeight: '700',
  },
  pillWarn: {
    paddingHorizontal: spacing.sm,
    paddingVertical: 2,
    borderRadius: 999,
    backgroundColor: colors.bgCardHover,
    borderWidth: 1,
    borderColor: colors.statusWarn,
  },
  pillWarnText: {
    color: colors.statusWarn,
    fontSize: 10,
    fontWeight: '700',
  },
  pillMuted: {
    paddingHorizontal: spacing.sm,
    paddingVertical: 2,
    borderRadius: 999,
    backgroundColor: colors.bgCard,
    borderWidth: 1,
    borderColor: colors.bgCardHover,
  },
  pillMutedText: {
    color: colors.textMuted,
    fontSize: 10,
    fontWeight: '700',
  },
  title: {
    color: colors.textPrimary,
    fontSize: fonts.sizeMd,
    fontWeight: '700',
  },
  compactTitle: {
    color: colors.textPrimary,
    fontSize: fonts.sizeSm,
    fontWeight: '700',
    flexShrink: 1,
  },
  detail: {
    color: colors.textSecondary,
    fontSize: fonts.sizeSm,
    lineHeight: 19,
  },
  summaryText: {
    color: colors.textSecondary,
    fontSize: fonts.sizeXs,
    lineHeight: 16,
  },
  mutedText: {
    color: colors.textMuted,
    fontSize: fonts.sizeXs,
  },
  questionBlock: {
    gap: spacing.xs + 2,
    paddingTop: spacing.xs,
  },
  questionPrompt: {
    color: colors.textPrimary,
    fontSize: fonts.sizeSm,
    fontWeight: '700',
  },
  optionCard: {
    padding: spacing.sm + 2,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.bgCardHover,
    backgroundColor: colors.bgCard,
    gap: 4,
    minHeight: 44,
    justifyContent: 'center',
  },
  optionCardSelected: {
    borderColor: colors.accent,
    backgroundColor: colors.bgCardHover,
  },
  optionTopRow: {
    flexDirection: 'row',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: spacing.xs,
  },
  optionLabel: {
    color: colors.textPrimary,
    fontSize: fonts.sizeSm,
    fontWeight: '700',
  },
  optionDesc: {
    color: colors.textSecondary,
    fontSize: fonts.sizeXs,
    lineHeight: 16,
  },
  field: {
    gap: 4,
  },
  fieldLabel: {
    color: colors.textMuted,
    fontSize: fonts.sizeXs,
    fontWeight: '700',
  },
  input: {
    color: colors.textPrimary,
    backgroundColor: colors.bgCard,
    borderColor: colors.bgCardHover,
    borderWidth: 1,
    borderRadius: radii.md,
    paddingHorizontal: spacing.sm + 2,
    paddingVertical: spacing.xs + 3,
    fontSize: fonts.sizeSm,
    minHeight: 40,
  },
  chipRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: spacing.xs,
  },
  chip: {
    paddingHorizontal: spacing.sm + 2,
    paddingVertical: spacing.xs + 2,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.bgCardHover,
    backgroundColor: colors.bgCard,
    minHeight: 34,
    justifyContent: 'center',
  },
  chipSelected: {
    borderColor: colors.accent,
    backgroundColor: colors.bgCardHover,
  },
  chipText: {
    color: colors.textSecondary,
    fontSize: fonts.sizeXs,
    fontWeight: '600',
  },
  chipTextSelected: {
    color: colors.accent,
    fontWeight: '700',
  },
  targetRow: {
    flexDirection: 'row',
    gap: spacing.sm,
  },
  targetField: {
    flex: 1,
    gap: 4,
  },
  pickerContainer: {
    padding: spacing.xs,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.bgCardHover,
    backgroundColor: colors.bgBase,
  },
  actionsRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: spacing.sm,
    paddingTop: spacing.xs,
  },
  primaryButton: {
    backgroundColor: colors.accent,
    borderRadius: radii.md,
    paddingHorizontal: spacing.md + 2,
    paddingVertical: spacing.sm,
    minHeight: 40,
    justifyContent: 'center',
    alignItems: 'center',
  },
  primaryButtonText: {
    color: colors.bgBase,
    fontWeight: '700',
    fontSize: fonts.sizeSm,
  },
  ghostButton: {
    backgroundColor: 'transparent',
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.bgCardHover,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    minHeight: 40,
    justifyContent: 'center',
    alignItems: 'center',
  },
  ghostButtonText: {
    color: colors.textSecondary,
    fontWeight: '600',
    fontSize: fonts.sizeSm,
  },
  errorText: {
    color: colors.statusFail,
    fontSize: fonts.sizeXs,
  },
  disabled: {
    opacity: 0.48,
  },
  linkList: {
    gap: spacing.xs + 2,
  },
  linkCard: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.sm,
    padding: spacing.sm + 2,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.bgCardHover,
    backgroundColor: colors.bgCard,
    minHeight: 44,
  },
  linkBody: {
    flex: 1,
    gap: 2,
  },
  linkLabel: {
    color: colors.accent,
    fontSize: fonts.sizeSm,
    fontWeight: '700',
  },
  linkArrow: {
    color: colors.textMuted,
    fontSize: fonts.sizeMd,
    fontWeight: '700',
  },
});
