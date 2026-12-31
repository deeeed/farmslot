import { TextInput } from 'react-native';

import { VoiceTextInput } from '../../../components/VoiceTextInput';
import { colors } from '../../../lib/theme';
import { visualReviewStyles as styles } from '../styles/visual-review.styles';

/** The comment of one annotation, dictated into when `voiceField` names it. */
export function AnnotationComment({
  body,
  editable,
  voiceField,
  onChange,
}: {
  body: string;
  editable: boolean;
  voiceField?: string;
  onChange: (body: string) => void;
}) {
  const input = {
    testID: 'visual-review-annotation-body',
    style: styles.input,
    editable,
    multiline: true,
    returnKeyType: 'done',
    submitBehavior: 'blurAndSubmit',
    placeholder: 'What should change here?',
    placeholderTextColor: colors.textMuted,
    value: body,
    onChangeText: (next: string) => {
      if (editable) onChange(next);
    },
  } as const;
  return voiceField ? (
    <VoiceTextInput voiceField={voiceField} {...input} />
  ) : (
    <TextInput {...input} />
  );
}
