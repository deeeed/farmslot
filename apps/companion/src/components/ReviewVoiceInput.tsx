import { useLocalSearchParams } from 'expo-router';
import { useContext } from 'react';

import { VoiceFieldContext, VoiceTextInput, type VoiceTextInputProps } from './VoiceTextInput';

export interface ReviewVoiceInputProps extends VoiceTextInputProps {
  /** What the text is for on its run, such as `note:AC1`. */
  about?: string;
}

/**
 * Names a field about a criterion after the run or decision its screen shows, so a recording finds
 * it again when the screen is reopened. `id` comes before `runId`: a decision's link can also carry
 * its run. Screens about several runs, such as a family, have none of these and leave the field
 * unnamed: two of their runs can have the same criterion id.
 */
function useReviewFieldName(): (about: string) => string | undefined {
  const { decisionId, id, runId } = useLocalSearchParams();
  const subject = decisionId ?? id ?? runId;
  return (about) => (typeof subject === 'string' ? `review:${subject}:${about}` : undefined);
}

export function ReviewVoiceInput({ about, voiceField, ...input }: ReviewVoiceInputProps) {
  const name = useReviewFieldName();
  return <VoiceTextInput voiceField={voiceField ?? (about && name(about))} {...input} />;
}

/** Deletes what was dictated for a draft the user drops. */
export function useForgetReviewVoice(): (about: string) => void {
  const name = useReviewFieldName();
  const voice = useContext(VoiceFieldContext);
  return (about) => {
    const field = name(about);
    if (field) voice?.forget(field);
  };
}
