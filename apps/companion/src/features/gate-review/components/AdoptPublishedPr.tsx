import { useRef, useState } from 'react';
import { Pressable, StyleSheet, Text, TextInput, useColorScheme, View } from 'react-native';

import { publicationGateColors } from '@farmslot/theme';

import { BottomSheet, BottomSheetScrollView } from '../../../components/BottomSheet';
import { toast } from '../../../lib/feedback';
import {
  adoptionFormProblem,
  type PublishedPrAdoptionForm,
} from '../../../lib/gate-review-adoption';
import { fonts, spacing } from '../../../lib/theme';
import { gateActionStyles } from '../styles/gate-actions.styles';

const FIELDS = [
  { key: 'prUrl', label: 'PR URL', placeholder: 'https://github.com/owner/repo/pull/123' },
  { key: 'headSha', label: 'Head SHA', placeholder: 'Full 40-character commit SHA' },
  { key: 'reason', label: 'Reason', placeholder: 'Why this head is approved' },
] as const;

function AdoptionFields({
  form,
  editable,
  onChange,
}: {
  form: PublishedPrAdoptionForm;
  editable: boolean;
  onChange: (form: PublishedPrAdoptionForm) => void;
}) {
  const appearance = useColorScheme();
  const palette = publicationGateColors[appearance === 'light' ? 'light' : 'dark'];
  return FIELDS.map(({ key, label, placeholder }) => (
    <View key={key} style={styles.field}>
      <Text style={[gateActionStyles.label, { color: palette.text }]}>{label}</Text>
      <TextInput
        testID={`companion-adopt-pr-${key}`}
        accessibilityLabel={label}
        multiline={key !== 'prUrl'}
        autoCapitalize={key === 'reason' ? 'sentences' : 'none'}
        autoCorrect={key === 'reason'}
        keyboardType={key === 'prUrl' ? 'url' : 'default'}
        value={form[key]}
        editable={editable}
        placeholder={placeholder}
        placeholderTextColor={palette.secondary}
        onChangeText={(text) => onChange({ ...form, [key]: text })}
        style={[
          gateActionStyles.input,
          key !== 'reason' && styles.compactInput,
          {
            color: palette.text,
            borderColor: palette.border,
            backgroundColor: palette.background,
          },
        ]}
      />
    </View>
  ));
}

/**
 * The form's draft and what became of it. The gate owns it apart from the button, so a live update
 * that moves or withdraws the button never drops what was typed.
 */
export function useAdoptPublishedPrForm(
  onSubmit: ((form: PublishedPrAdoptionForm) => Promise<string | null>) | undefined,
) {
  const [form, setForm] = useState<PublishedPrAdoptionForm | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Closing while a request is out leaves it running; its error is then a toast.
  const opened = useRef(0);
  const show = (next: PublishedPrAdoptionForm | null) => {
    opened.current++;
    setForm(next);
    setError(null);
  };
  const submit = async () => {
    if (!form || !onSubmit) return;
    const sentFrom = opened.current;
    setError(null);
    const failure = await onSubmit(form);
    if (sentFrom !== opened.current) {
      if (failure) toast.error('PR was not adopted', failure);
    } else if (failure) setError(failure);
    else show(null);
  };
  return { form, error, setForm, open: show, close: () => show(null), submit };
}

export function AdoptPublishedPrButton({
  disabled,
  sending,
  onPress,
}: {
  disabled: boolean;
  sending: boolean;
  onPress: () => void;
}) {
  const appearance = useColorScheme();
  const palette = publicationGateColors[appearance === 'light' ? 'light' : 'dark'];
  return (
    <Pressable
      testID="companion-gate-review-adopt-published-pr"
      accessibilityRole="button"
      accessibilityLabel="Adopt published PR"
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={onPress}
      style={[
        gateActionStyles.button,
        { borderColor: palette.border, backgroundColor: palette.surface },
        disabled && gateActionStyles.disabled,
      ]}
    >
      <Text style={[styles.buttonText, { color: palette.text }]}>
        {sending ? 'Adopting…' : 'Adopt published PR'}
      </Text>
    </Pressable>
  );
}

/** Records a PR that is already on GitHub as this gate's publication, on the operator's word. */
export function AdoptPublishedPrSheet({
  model,
  disabled,
  sending,
}: {
  model: ReturnType<typeof useAdoptPublishedPrForm>;
  disabled: boolean;
  sending: boolean;
}) {
  const appearance = useColorScheme();
  const palette = publicationGateColors[appearance === 'light' ? 'light' : 'dark'];
  const { form, error, close } = model;
  if (!form) return null;
  const problem = adoptionFormProblem(form);
  const blocked = disabled || Boolean(problem);
  return (
    <BottomSheet
      presentation="modal"
      visible
      onClose={close}
      keyboardAvoiding
      testID="companion-adopt-pr"
      accessibilityLabel="Adopt published PR"
      backdropTestID="companion-adopt-pr-backdrop"
      backdropAccessibilityLabel="Close Adopt published PR"
      sheetStyle={[styles.sheet, { borderColor: palette.border, backgroundColor: palette.surface }]}
    >
      <BottomSheetScrollView
        contentContainerStyle={styles.body}
        keyboardShouldPersistTaps="handled"
      >
        <Text style={[styles.title, { color: palette.text }]}>Adopt published PR</Text>
        <Text style={{ color: palette.secondary }}>
          Use a PR already published or merged on GitHub as this run&apos;s publication. You attest
          that you reviewed this exact head.
        </Text>
        <AdoptionFields form={form} editable={!sending} onChange={model.setForm} />
        {error || problem ? (
          <Text
            testID={error ? 'companion-adopt-pr-error' : 'companion-adopt-pr-problem'}
            accessibilityRole={error ? 'alert' : undefined}
            style={{ color: error ? palette.warning : palette.secondary }}
          >
            {error ?? problem}
          </Text>
        ) : null}
        <View style={styles.actions}>
          <Pressable
            testID="companion-adopt-pr-confirm"
            accessibilityRole="button"
            accessibilityState={{ disabled: blocked }}
            disabled={blocked}
            onPress={() => void model.submit()}
            style={[
              gateActionStyles.button,
              { borderColor: palette.accent, backgroundColor: palette.accent },
              blocked && gateActionStyles.disabled,
            ]}
          >
            <Text style={[styles.buttonText, { color: palette.onAccent }]}>
              {sending ? 'Adopting…' : 'Attest and adopt'}
            </Text>
          </Pressable>
          <Pressable
            testID="companion-adopt-pr-cancel"
            accessibilityRole="button"
            onPress={close}
            style={[gateActionStyles.button, { borderColor: palette.border }]}
          >
            <Text style={[styles.buttonText, { color: palette.text }]}>
              {sending ? 'Close' : 'Cancel'}
            </Text>
          </Pressable>
        </View>
      </BottomSheetScrollView>
    </BottomSheet>
  );
}

const styles = StyleSheet.create({
  sheet: { borderWidth: 1 },
  body: { gap: spacing.md, paddingHorizontal: spacing.lg, paddingVertical: spacing.sm },
  title: { fontSize: fonts.sizeMd, fontWeight: '700' },
  field: { gap: spacing.xs },
  compactInput: { minHeight: 44 },
  actions: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm },
  buttonText: { fontWeight: '600' },
});
