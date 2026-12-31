// onboarding/pack-error.ts: failures of `project add`, import, update and export.
import type { ProjectOperationErrorCode } from '@farmslot/protocol';

export class AddError extends Error {}

/** A failure the operator can act on: `code` says which, so clients never parse the message. */
export class PackOperationError extends AddError {
  constructor(
    readonly code: ProjectOperationErrorCode,
    message: string,
    /** `PROJECT_BUSY`: the active runs. */
    readonly runs?: string[],
  ) {
    super(message);
  }
}
