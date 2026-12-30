/** A refusal of the voice endpoint, with the status and code its caller sees. */
export class VoiceSttHttpError extends Error {
  constructor(
    readonly statusCode: number,
    readonly code: string,
    message: string,
    readonly extra?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'VoiceSttHttpError';
  }
}
