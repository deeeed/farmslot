import { type EventFrame, Events, type Run, type RunUpdatedPayload } from '@farmslot/protocol';

/** An event payload already serialized as JSON, so a fan-out serializes it once for every recipient. */
export class SerializedPayload {
  constructor(readonly json: string) {}
}

/**
 * Sends one event to a client. `sent` runs once the frame has left the socket's queue, so a stream
 * can bound its own backlog. `ws.bufferedAmount` cannot: it also counts every other reply.
 */
export type EventEmitter = (event: string, payload: unknown, sent?: () => void) => void;

/** The text of an event frame; a serialized payload is written into it unchanged. */
export function eventFrameText(event: string, payload: unknown, seq: number): string {
  if (payload instanceof SerializedPayload)
    return `{"type":"event","event":${JSON.stringify(event)},"payload":${payload.json},"seq":${seq}}`;
  const frame: EventFrame = { type: 'event', event, payload, seq };
  return JSON.stringify(frame);
}

/**
 * The payload as a connection receives it. `run.updated` goes out as a notice: the CLI's run
 * watch and recipe proofs read only its fields, and other clients reread the run. The gateway's
 * own observers keep the whole run, in-process.
 */
export function wirePayload(event: string, payload: unknown): unknown {
  if (event !== Events.RUN_UPDATED) return payload;
  const run = (payload as { run?: Run } | undefined)?.run;
  if (!run) return payload;
  const notice: RunUpdatedPayload = {
    run: {
      id: run.id,
      project: run.project,
      status: run.status,
      slotId: run.slotId,
      updatedAt: run.updatedAt,
    },
  };
  return notice;
}

/**
 * `fleet.updated` carries the whole fleet, which the CLI and the TUI render, and
 * `pr.list.updated` the whole PR list when it changed. A connection on entity sync holds those
 * rows already and uses the events only as notices: this is the frame it gets. Undefined for
 * every other event.
 */
export function withoutHeldList(frame: EventFrame): EventFrame | undefined {
  if (frame.event === Events.FLEET_UPDATED) return { ...frame, payload: {} };
  if (frame.event !== Events.PR_LIST_UPDATED) return undefined;
  const payload: unknown = frame.payload;
  return {
    ...frame,
    payload:
      payload && typeof payload === 'object'
        ? Object.fromEntries(Object.entries(payload).filter(([field]) => field !== 'prs'))
        : payload,
  };
}
