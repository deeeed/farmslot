import React from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import type { ReviewDispatchViewModel } from '@farmslot/review-dispatch';

import { ScalePressable } from '../../../components/ui/ScalePressable';
import { colors, fonts, radii, spacing } from '../../../lib/theme';
import { ReviewDispatchPicker } from '../../review-dispatch/ReviewDispatchPicker';
import type {
  DecisionDockAction,
  DecisionDockActionInput,
  DecisionDockState,
} from '../decision-dock-model';
import { decisionWorkspaceStyles as screenStyles } from '../styles/decision-workspace.styles';

export function DecisionInlineActionList({
  actions,
  actionsCurrent,
  reviewBudgetRemaining,
  reviewPicker,
  onResolve,
}: {
  actions: readonly (DecisionDockActionInput & { description?: string })[];
  actionsCurrent: boolean;
  reviewBudgetRemaining?: number;
  reviewPicker: ReviewDispatchViewModel;
  onResolve: (actionId: string, selectionData?: Record<string, unknown>) => void;
}) {
  return (
    <>
      {actions.map((action) => {
        if (action.id === 'request-review') {
          return (
            <ReviewDispatchPicker
              key={action.id}
              model={reviewPicker}
              testID="companion-gate-review"
              disabled={!actionsCurrent || action.disabled || reviewBudgetRemaining === 0}
              action="request-review"
              actionLabel={action.label}
              onInvoke={(actionId, payload) => onResolve(actionId, { reviewRequest: payload })}
            />
          );
        }
        return (
          <Pressable
            key={action.id}
            testID={`companion-decision-action-${action.id}`}
            disabled={action.disabled}
            accessibilityState={{ disabled: action.disabled }}
            style={[
              screenStyles.actionButton,
              action.style === 'primary' && { backgroundColor: colors.accent },
              action.style === 'danger' && { backgroundColor: colors.statusFail },
              action.disabled && screenStyles.actionButtonDisabled,
            ]}
            onPress={() => onResolve(action.id)}
          >
            <Text style={screenStyles.actionText}>{action.label}</Text>
            {action.description && (
              <Text style={screenStyles.actionDescription}>{action.description}</Text>
            )}
          </Pressable>
        );
      })}
    </>
  );
}

interface DecisionStickyDockProps {
  state: DecisionDockState;
  bottomInset: number;
  onAction: (actionId: string) => void;
  onJumpToActions: () => void;
}

export function DecisionStickyDock({
  state,
  bottomInset,
  onAction,
  onJumpToActions,
}: DecisionStickyDockProps) {
  if (state.kind === 'hidden') return null;

  return (
    <View
      testID="companion-decision-sticky-dock"
      style={[styles.dock, { paddingBottom: Math.max(bottomInset, spacing.md) }]}
    >
      {state.kind === 'jump' ? (
        <View style={styles.jumpRow}>
          <Text style={styles.jumpHint} numberOfLines={1}>
            {state.hint}
          </Text>
          <ScalePressable
            haptic="selection"
            scaleTo={0.97}
            onPress={onJumpToActions}
            testID="companion-decision-dock-jump"
            accessibilityRole="button"
            accessibilityLabel={state.label}
            style={styles.jumpPill}
          >
            <Text style={styles.jumpPillText}>{state.label}</Text>
          </ScalePressable>
        </View>
      ) : (
        <View style={styles.actionRow}>
          {state.secondary.map((action) => (
            <DockButton
              key={action.id}
              action={action}
              prominent={false}
              onPress={() => onAction(action.id)}
            />
          ))}
          {state.overflowCount > 0 ? (
            <ScalePressable
              haptic="selection"
              scaleTo={0.96}
              onPress={onJumpToActions}
              testID="companion-decision-dock-more"
              accessibilityRole="button"
              accessibilityLabel={`Jump to ${state.overflowCount} more actions`}
              style={styles.moreButton}
            >
              <Text style={styles.moreText}>+{state.overflowCount} ↓</Text>
            </ScalePressable>
          ) : null}
          {state.primary ? (
            <DockButton
              action={state.primary}
              prominent
              onPress={() => onAction(state.primary!.id)}
            />
          ) : null}
        </View>
      )}
    </View>
  );
}

function DockButton({
  action,
  prominent,
  onPress,
}: {
  action: DecisionDockAction;
  prominent: boolean;
  onPress: () => void;
}) {
  const isDanger = action.style === 'danger';
  const isPrimary = prominent && !isDanger;

  return (
    <ScalePressable
      haptic={isPrimary || isDanger ? 'light' : 'selection'}
      scaleTo={0.97}
      disabled={action.disabled}
      onPress={onPress}
      testID={`companion-decision-dock-action-${action.id}`}
      accessibilityRole="button"
      accessibilityLabel={action.label}
      accessibilityState={{ disabled: action.disabled }}
      style={[
        styles.button,
        prominent && styles.buttonPrimaryFlex,
        isPrimary && styles.buttonAccent,
        isDanger && styles.buttonDanger,
        !isPrimary && !isDanger && styles.buttonSecondary,
        action.disabled && styles.buttonDisabled,
      ]}
    >
      <Text
        numberOfLines={1}
        style={[
          styles.buttonText,
          isPrimary && styles.buttonTextOnAccent,
          isDanger && styles.buttonTextOnDanger,
        ]}
      >
        {action.label}
      </Text>
    </ScalePressable>
  );
}

const styles = StyleSheet.create({
  dock: {
    backgroundColor: colors.bgSurface,
    borderTopColor: colors.borderSubtle,
    borderTopWidth: 1,
    paddingHorizontal: spacing.lg,
    paddingTop: spacing.md,
  },
  jumpRow: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: spacing.md,
    justifyContent: 'space-between',
  },
  jumpHint: {
    color: colors.textSecondary,
    flex: 1,
    fontSize: fonts.sizeXs,
    fontWeight: '700',
  },
  jumpPill: {
    backgroundColor: colors.accent,
    borderRadius: radii.pill,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.sm + 2,
  },
  jumpPillText: {
    color: colors.bgBase,
    fontSize: fonts.sizeSm,
    fontWeight: '900',
  },
  actionRow: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: spacing.sm,
  },
  button: {
    alignItems: 'center',
    borderRadius: radii.md,
    borderWidth: 1,
    justifyContent: 'center',
    minHeight: 44,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
  },
  buttonPrimaryFlex: {
    flex: 1,
  },
  buttonAccent: {
    backgroundColor: colors.accent,
    borderColor: colors.accent,
  },
  buttonDanger: {
    backgroundColor: colors.statusFail + '22',
    borderColor: colors.statusFail + '88',
  },
  buttonSecondary: {
    backgroundColor: colors.bgCard,
    borderColor: colors.borderStrong,
  },
  buttonDisabled: {
    opacity: 0.42,
  },
  buttonText: {
    color: colors.textPrimary,
    fontSize: fonts.sizeSm,
    fontWeight: '800',
  },
  buttonTextOnAccent: {
    color: colors.bgBase,
    fontWeight: '900',
  },
  buttonTextOnDanger: {
    color: colors.statusFail,
  },
  moreButton: {
    alignItems: 'center',
    backgroundColor: colors.bgInput,
    borderColor: colors.borderSubtle,
    borderRadius: radii.md,
    borderWidth: 1,
    justifyContent: 'center',
    minHeight: 44,
    paddingHorizontal: spacing.md,
  },
  moreText: {
    color: colors.textSecondary,
    fontSize: fonts.sizeXs,
    fontWeight: '800',
  },
});
