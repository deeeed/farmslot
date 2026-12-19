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
 * Gateway RPC error codes proving a `native.session.send` was rejected BEFORE admission into the
 * target session. Any other error (socket drop, timeout, `INTERNAL_ERROR`, etc.) has uncertain
 * delivery: keep the pending claim so the reconciler resolves or expires it without double-sending.
 */
const CONFIRMED_NON_ADMISSION_CODES: ReadonlySet<string> = new Set([
  'INVALID_PARAMS',
  'CONFLICT',
  'FORBIDDEN',
  'UNAUTHORIZED',
  'AUTH_REQUIRED',
  'AUTH_FAILED',
  'AUTH_SESSION_ENDED',
  'NOT_FOUND',
  'SESSION_NOT_FOUND',
  'NODE_NOT_FOUND',
  'NODE_OFFLINE',
]);

function isConfirmedNonAdmissionError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const code = 'code' in err && typeof err.code === 'string' ? err.code : '';
  return CONFIRMED_NON_ADMISSION_CODES.has(code);
}

async function finalizeSubmittedPlanCardReceipt(params: {
  entry: PinnedPlanCardEntry;
  commandId: string;
  isDecision: boolean;
  boundedSummary: string;
  transition: (input: WorkGraphCardTransitionInput) => Promise<unknown>;
}): Promise<PlanCardReplyExecutionResult> {
  const incarnationGuard = params.entry.card.incarnation
    ? { expectedIncarnation: params.entry.card.incarnation }
    : {};
  try {
    await params.transition(
      params.isDecision
        ? {
            graphId: params.entry.graphId,
            cardId: params.entry.card.id,
            expectedRevision: params.entry.card.revision,
            ...incarnationGuard,
            expectedPendingCommandId: params.commandId,
            receiptStatus: 'past',
            receiptSummary: params.boundedSummary,
            pendingCommand: null,
          }
        : {
            graphId: params.entry.graphId,
            cardId: params.entry.card.id,
            expectedRevision: params.entry.card.revision,
            ...incarnationGuard,
            expectedPendingCommandId: params.commandId,
            receiptStatus: 'open',
            pendingCommand: null,
          },
    );
  } catch (receiptErr) {
    return {
      status: 'submitted',
      error: `Reply delivered to Co-Pilot Lead, but updating the Plan receipt failed: ${
        receiptErr instanceof Error ? receiptErr.message : String(receiptErr)
      }`,
    };
  }
  return {
    status: 'submitted',
    notice: `Sent response to Co-Pilot Lead (${params.entry.card.card.title}).`,
  };
}

async function claimPlanCardReply(params: {
  entry: PinnedPlanCardEntry;
  target: PlanCardReplyTarget;
  commandId: string;
  boundedSummary: string;
  isVisual: boolean;
  incarnationGuard: { expectedIncarnation?: string };
  transition: (input: WorkGraphCardTransitionInput) => Promise<unknown>;
}): Promise<void> {
  await params.transition({
    graphId: params.entry.graphId,
    cardId: params.entry.card.id,
    expectedRevision: params.entry.card.revision,
    ...params.incarnationGuard,
    expectedStatus: 'open',
    receiptStatus: 'open',
    pendingCommand: {
      commandId: params.commandId,
      summary: params.boundedSummary,
      sessionId: params.target.sessionId,
      executionNodeId: params.target.executionNodeId,
      ...(params.isVisual ? { keepOpenOnSubmit: true } : {}),
    },
  });
}

export interface ExecutePlanCardReplyParams {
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
    planCardClaim?: {
      graphId: string;
      cardId: string;
      expectedRevision: number;
      expectedIncarnation?: string;
    };
  }) => Promise<PlanCardReplySendResult>;
}

/**
 * Shared state machine for submitting an operator response on a Plan Lead card:
 * 1. Bounds receipt summary before sending (preserving full `replyText` for Lead).
 * 2. Claims the open card revision (`expectedRevision` + `pendingCommand`) BEFORE sending for both
 *    decision cards and `visual` annotations (`keepOpenOnSubmit: true`) so stale proposals,
 *    concurrent replies, and queued visual annotations are tracked durably.
 * 3. Keeps queued replies pending (`receiptStatus: 'open'` + `pendingCommand`) until submitted.
 * 4. Releases the claim only on confirmed non-admission; uncertain delivery failures keep the claim
 *    so the gateway reconciler can settle or expire it without inviting a duplicate send.
 */
export async function executePlanCardReply(
  params: ExecutePlanCardReplyParams,
): Promise<PlanCardReplyExecutionResult> {
  const { entry, target, commandId } = params;
  const isDecision = isInteractiveDecisionCardKind(entry.card.card.kind);
  const isVisual = entry.card.card.kind === 'visual';
  const trackPending = isDecision || isVisual;
  const boundedSummary = clampWorkGraphCardReceiptSummary(params.summary);
  const incarnationGuard = entry.card.incarnation
    ? { expectedIncarnation: entry.card.incarnation }
    : {};
  let claimed = false;

  const releaseClaim = async () => {
    if (!claimed) return;
    try {
      await params.transition({
        graphId: entry.graphId,
        cardId: entry.card.id,
        expectedRevision: entry.card.revision,
        ...incarnationGuard,
        expectedPendingCommandId: commandId,
        receiptStatus: 'open',
        pendingCommand: null,
      });
    } catch (rollbackErr) {
      // Best-effort rollback: server state wins if the card changed or connection dropped.
      console.warn('[plan-cards] failed to release reply claim:', rollbackErr);
    }
  };

  try {
    if (trackPending) {
      await claimPlanCardReply({
        entry,
        target,
        commandId,
        boundedSummary,
        isVisual,
        incarnationGuard,
        transition: params.transition,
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
      ...(trackPending
        ? {
            planCardClaim: {
              graphId: entry.graphId,
              cardId: entry.card.id,
              expectedRevision: entry.card.revision,
              ...incarnationGuard,
            },
          }
        : {}),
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
    if (trackPending) {
      return finalizeSubmittedPlanCardReceipt({
        entry,
        commandId,
        isDecision,
        boundedSummary,
        transition: params.transition,
      });
    }
    return {
      status: 'submitted',
      notice: `Sent response to Co-Pilot Lead (${entry.card.card.title}).`,
    };
  } catch (err) {
    if (claimed && !isConfirmedNonAdmissionError(err)) {
      return {
        status: 'queued',
        commandId,
        notice: `Delivery unconfirmed for ${entry.card.card.title} — reconciling with Co-Pilot Lead.`,
      };
    }
    await releaseClaim();
    return { status: 'failed', error: err instanceof Error ? err.message : String(err) };
  }
}
