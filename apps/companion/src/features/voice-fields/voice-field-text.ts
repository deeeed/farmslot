import { mergeDictatedTranscript } from '../native-conversation/local-voice-dictation';

/** Adds dictated text to a field, up to the length it allows, as typing would. */
export function addDictatedText(value: string, transcript: string, maxLength?: number): string {
  return mergeDictatedTranscript(value, transcript).slice(0, maxLength);
}

/**
 * The text a field holds now. Its owner renders a change later than the next transcript can come,
 * so what was put in last counts until the owner passes another value.
 */
export class FieldText {
  private rendered: string;
  private latest: string;

  constructor(value: string) {
    this.rendered = value;
    this.latest = value;
  }

  render(value: string): void {
    if (value === this.rendered) return;
    this.rendered = value;
    this.latest = value;
  }

  add(transcript: string, maxLength?: number): string {
    this.latest = addDictatedText(this.latest, transcript, maxLength);
    return this.latest;
  }
}
