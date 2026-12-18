import { isInteractiveDecisionCardKind } from '../interactive-cards.js';

import {
  clampWorkGraphCardReceiptSummary,
  type PinnedPlanCardEntry,
  type WorkGraphCardTransitionInput,
} from './work-graph-cards.js';

/** Format an operator interaction on a Plan Lead card as a concise, attributed Co-Pilot reply. */
export function formatPlanCardLeadReply(params: {
  graphId: string;
  graphTitle?: string;
  cardId: string;
  replyText: string;
}): string {
  const titlePart = params.graphTitle?.trim() ? ` (${params.graphTitle.trim()})` : '';
  return `[Plan card ${params.graphId}/${params.cardId}${titlePart}]\n${params.replyText.trim()}`;
}

export interface PlanCardReplyTarget {
  sessionId: string;
  executionNodeId: string;
  via: 'copilot' | 'author-session';
}

/**
 * Resolve the rollover-safe reply target for a Plan Lead card interaction:
 * 1. Prefer the live Co-Pilot Lead session from `copilot.status` (`status === 'running'`),
 *    so replies survive Co-Pilot session rollovers cleanly.
 * 2. Fall back only to a gateway-projected live `lead` session node on the same graph
 *    (`session.role === 'lead'` and active status `running` or `waiting`, matching `authorSessionId`
 *    when present). Never routes to worker/reviewer or settled sessions.
 */
export function resolvePlanCardLeadTarget(params: {
  copilot?: {
    status?: string;
    nativeSession?: { sessionId?: string; executionNodeId?: string };
  } | null;
  authorSessionId?: string;
  graphNodes?: readonly {
    kind?: string;
    status?: string;
    session?: { nativeSessionId?: string; executionNodeId?: string; role?: string };
  }[];
}): PlanCardReplyTarget | null {
  const copilotSession = params.copilot?.nativeSession;
  if (
    params.copilot?.status === 'running' &&
    copilotSession?.sessionId?.trim() &&
    copilotSession.executionNodeId?.trim()
  ) {
    return {
      sessionId: copilotSession.sessionId.trim(),
      executionNodeId: copilotSession.executionNodeId.trim(),
      via: 'copilot',
    };
  }
  const authorId = params.authorSessionId?.trim();
  if (params.graphNodes?.length) {
    const matched = params.graphNodes.find(
      (node) =>
        node.kind === 'session' &&
        node.session?.role === 'lead' &&
        (node.status === 'running' || node.status === 'waiting') &&
        Boolean(node.session.nativeSessionId?.trim()) &&
        Boolean(node.session.executionNodeId?.trim()) &&
        (!authorId || node.session.nativeSessionId === authorId),
    );
    if (matched?.session?.nativeSessionId && matched.session.executionNodeId) {
      return {
        sessionId: matched.session.nativeSessionId.trim(),
        executionNodeId: matched.session.executionNodeId.trim(),
        via: 'author-session',
      };
    }
  }
  return null;
}

export interface PlanCardReplySendResult {
  commandId: string;
  queued?: boolean;
  submitted: boolean;
  accepted: boolean;
}

export type PlanCardReplyExecutionResult =
  | { status: 'submitted'; notice?: string; error?: string }
  | { status: 'queued'; commandId: string; notice: string }
  | { status: 'failed'; error: string };

/**
 * Shared state machine for submitting an operator response on a Plan Lead card:
 * 1. Bounds receipt summary before sending (preserving full `replyText` for Lead).
 * 2. Claims the open card revision (`expectedRevision` + `pendingCommand`) BEFORE sending so
 *    stale proposals and concurrent double-replies fail closed.
 * 3. Keeps queued replies pending (`receiptStatus: 'open'` + `pendingCommand`) until submitted.
 * 4. Separates delivery failures (rolling back claim) from receipt-update failures (never inviting
 *    a duplicate send after delivery succeeded).
 */
export async function executePlanCardReply(params: {
  entry: PinnedPlanCardEntry;
  target: PlanCardReplyTarget;
  commandId: string;
  replyText: string;
  summary: string;
  transition: (input: WorkGraphCardTransitionInput) => Promise<unknown>;
  send: (input: {
    sessionId: string;
    executionNodeId: string;
    commandId: string;
    text: string;
  }) => Promise<PlanCardReplySendResult>;
}): Promise<PlanCardReplyExecutionResult> {
  const { entry, target, commandId } = params;
  const isDecision = isInteractiveDecisionCardKind(entry.card.card.kind);
  const boundedSummary = clampWorkGraphCardReceiptSummary(params.summary);
  let claimed = false;

  const releaseClaim = async () => {
    if (!claimed) return;
    try {
      await params.transition({
        graphId: entry.graphId,
        cardId: entry.card.id,
        expectedRevision: entry.card.revision,
        receiptStatus: 'open',
        pendingCommand: null,
      });
    } catch {
      // Best-effort rollback: server state wins if the card changed or connection dropped.
    }
  };

  try {
    if (isDecision) {
      await params.transition({
        graphId: entry.graphId,
        cardId: entry.card.id,
        expectedRevision: entry.card.revision,
        expectedStatus: 'open',
        receiptStatus: 'open',
        pendingCommand: {
          commandId,
          summary: boundedSummary,
          sessionId: target.sessionId,
          executionNodeId: target.executionNodeId,
        },
      });
      claimed = true;
    }

    const result = await params.send({
      sessionId: target.sessionId,
      executionNodeId: target.executionNodeId,
      commandId,
      text: formatPlanCardLeadReply({
        graphId: entry.graphId,
        graphTitle: entry.graphTitle,
        cardId: entry.card.id,
        replyText: params.replyText,
      }),
    });
    if (!result.queued && !result.submitted && !result.accepted) {
      await releaseClaim();
      return {
        status: 'failed',
        error: 'Co-Pilot Lead did not accept the reply. Check session status and retry.',
      };
    }
    if (result.queued && !result.submitted) {
      return {
        status: 'queued',
        commandId: result.commandId,
        notice: `Queued response for Co-Pilot Lead (${entry.card.card.title}).`,
      };
    }
    if (isDecision) {
      try {
        await params.transition({
          graphId: entry.graphId,
          cardId: entry.card.id,
          expectedRevision: entry.card.revision,
          receiptStatus: 'past',
          receiptSummary: boundedSummary,
          pendingCommand: null,
        });
      } catch (receiptErr) {
        return {
          status: 'submitted',
          error: `Reply delivered to Co-Pilot Lead, but updating the Plan receipt failed: ${
            receiptErr instanceof Error ? receiptErr.message : String(receiptErr)
          }`,
        };
      }
    }
    return {
      status: 'submitted',
      notice: `Sent response to Co-Pilot Lead (${entry.card.card.title}).`,
    };
  } catch (err) {
    await releaseClaim();
    return { status: 'failed', error: err instanceof Error ? err.message : String(err) };
  }
}
