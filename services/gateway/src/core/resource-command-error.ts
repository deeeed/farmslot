/** A resource could not be observed on its owning machine. This is not provider failure. */
export class ResourceCommandUnavailableError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'ResourceCommandUnavailableError';
  }
}

/** The owning machine was unavailable before a control hook was sent, so the hook never ran. */
export class ResourceHookNotSentError extends ResourceCommandUnavailableError {}
