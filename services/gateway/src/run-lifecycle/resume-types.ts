import type { Run, RunStatus } from '@farmslot/protocol';

export interface RunResumeAcknowledgement {
  run: Run;
  previousGeneration: number;
  generation: number;
  stepName: string;
  /**
   * Where the run ended up. An ordinary resume re-enters its monitor or
   * ci-watch loop; a gate-park restore keeps the status the park preserved, so
   * this is the run's own gate status rather than one of those two.
   */
  status: RunStatus;
  acknowledgedAt: string;
  /**
   * Set only by the gate-park branch: the run was never `paused` and nothing
   * was re-driven, so the generation is unchanged by design. Callers that check
   * an ordinary resume advanced the generation must not apply that rule here.
   */
  gateParkHold?: true;
  /**
   * Set when the gate loop had already exited and restore had to re-present the
   * gate. The generation DOES advance here, unlike `gateParkHold`: there was no
   * live loop left to fence out, and the replay has to take ownership.
   */
  gateParkReplayed?: true;
}
