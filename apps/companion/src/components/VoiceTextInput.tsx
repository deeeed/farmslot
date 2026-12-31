import { type ComponentType, createContext, type ReactNode, type Ref, useContext } from 'react';
import {
  type StyleProp,
  TextInput,
  type TextInputInstance,
  type TextInputProps,
  type ViewStyle,
} from 'react-native';

import { colors } from '../lib/theme';

export interface VoiceFieldProps {
  field?: string;
  value: string;
  onChangeText: (value: string) => void;
  editable: boolean;
  maxLength?: number;
  label: string;
  testID: string;
  style?: StyleProp<ViewStyle>;
  /** The text input. */
  children: ReactNode;
}

/** Set once, by `VoiceDictationProvider`. */
export const VoiceFieldContext = createContext<{
  /** Puts a microphone next to a text input. */
  Field: ComponentType<VoiceFieldProps>;
  /** Deletes the recordings of a field whose draft was dropped. */
  forget: (field: string) => void;
} | null>(null);

export interface VoiceTextInputProps extends Omit<TextInputProps, 'value' | 'onChangeText'> {
  ref?: Ref<TextInputInstance>;
  value: string;
  onChangeText: (value: string) => void;
  /**
   * Names the field and what it is about, such as `queued:<command id>`. A recording belongs to
   * it: its text only goes into a field of this name, also when that one is shown again later.
   * Left out where nothing on screen names it: the recording then ends with this very input.
   */
  voiceField?: string;
  /** For the input together with its microphone. */
  containerStyle?: StyleProp<ViewStyle>;
}

/**
 * A text input that can be dictated into. For prose only: URLs, hosts, tokens, search boxes,
 * ticket keys, branches and model ids stay a plain `TextInput`.
 */
export function VoiceTextInput({ voiceField, containerStyle, ...input }: VoiceTextInputProps) {
  const VoiceField = useContext(VoiceFieldContext)?.Field;
  if (!VoiceField) return <TextInput placeholderTextColor={colors.textMuted} {...input} />;
  return (
    <VoiceField
      field={voiceField}
      value={input.value}
      onChangeText={input.onChangeText}
      editable={input.editable !== false}
      maxLength={input.maxLength}
      label={input.accessibilityLabel ?? input.placeholder ?? 'text'}
      testID={input.testID ?? 'companion-voice-field'}
      style={containerStyle}
    >
      <TextInput
        placeholderTextColor={colors.textMuted}
        {...input}
        style={[input.style, { flex: 1 }]}
      />
    </VoiceField>
  );
}
