import React from 'react';
import { Pressable, Text, View } from 'react-native';

import { EVAL_NO_RECIPES_HELP } from '@farmslot/protocol';

import { evalsStyles as styles } from '../styles/evals.styles';

/** The no-recipe baseline. One that is on can always be turned off, whatever the cases are. */
export function NoRecipesChoice({
  id,
  selected,
  problem,
  busy,
  onToggle,
}: {
  id: string;
  selected: boolean;
  /** Why the cases rule the baseline out; null when they do not. */
  problem: string | null;
  busy: boolean;
  onToggle: () => void;
}) {
  const disabled = busy || (problem !== null && !selected);
  return (
    <>
      <View style={styles.choices}>
        <Pressable
          testID={`evals-${id}-no-recipes`}
          accessibilityRole="switch"
          accessibilityLabel="No recipes"
          accessibilityState={{ checked: selected, disabled }}
          disabled={disabled}
          style={[
            styles.choice,
            selected && styles.choiceSelected,
            disabled && styles.buttonDisabled,
          ]}
          onPress={onToggle}
        >
          <Text style={[styles.choiceText, selected && styles.choiceTextSelected]}>No recipes</Text>
        </Pressable>
      </View>
      <Text testID={`evals-${id}-no-recipes-help`} style={problem ? styles.warn : styles.body}>
        {problem ?? EVAL_NO_RECIPES_HELP}
      </Text>
    </>
  );
}
