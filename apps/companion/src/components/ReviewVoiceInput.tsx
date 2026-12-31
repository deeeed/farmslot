import { useLocalSearchParams } from 'expo-router';

import { VoiceTextInput, type VoiceTextInputProps } from './VoiceTextInput';

export interface ReviewVoiceInputProps extends VoiceTextInputProps {
  /** What the text is for on its run, such as `note:AC1`. */
  about?: string;
}

/**
 * A voice text input about a criterion, named after the run or decision its screen shows, so a
 * recording finds it again when the screen is reopened. Screens about several runs, such as a
 * family, leave it unnamed: two of their runs can have the same criterion id.
 */
export function ReviewVoiceInput({ about, voiceField, ...input }: ReviewVoiceInputProps) {
  const { decisionId, runId, id } = useLocalSearchParams();
  const subject = decisionId ?? runId ?? id;
  const named = about && typeof subject === 'string' ? `review:${subject}:${about}` : undefined;
  return <VoiceTextInput voiceField={voiceField ?? named} {...input} />;
}
