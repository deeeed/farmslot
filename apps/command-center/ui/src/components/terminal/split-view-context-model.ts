import type { AgentContext, AgentContextSummary, SlotStatus } from '@farmslot/protocol';
import {
  nativeWorkerTabs,
  nativeWorkerTargetLive,
  type NativeWorkerViewTarget,
} from '@farmslot/review-dispatch';

export type SplitViewNativeWorkerTab = ReturnType<typeof nativeWorkerTabs>[number];

export interface SplitViewContextSelection {
  tabs: SplitViewNativeWorkerTab[];
  nativeWorker: NativeWorkerViewTarget | undefined;
  contextId: string;
  role: string;
  bareSession: boolean;
}

export interface ResolveSplitViewContextInput {
  contexts: readonly AgentContext[];
  /** Optional fleet slots snapshot for fallback contexts when the run list has not hydrated yet. */
  slots?: readonly Pick<SlotStatus, 'slot' | 'agentContexts'>[];
  runId?: string;
  slotId?: string;
  /** `undefined` means no explicit user pick yet; `''` means user explicitly chose bare tmux. */
  selectedContextId: string | undefined;
  hashContextId?: string;
}

function effectiveContexts(
  contexts: readonly AgentContext[],
  slots: readonly Pick<SlotStatus, 'slot' | 'agentContexts'>[] | undefined,
  runId: string | undefined,
  slotId: string | undefined,
): readonly AgentContext[] {
  if (contexts.length > 0) return contexts;
  const slotContexts: readonly AgentContextSummary[] | undefined = slotId
    ? slots?.find((s) => s.slot === slotId)?.agentContexts
    : undefined;
  if (!slotContexts?.length) return [];
  const matching = runId ? slotContexts.filter((ctx) => ctx.runId === runId) : slotContexts;
  return matching.map((ctx) => ({
    ...ctx,
    runId: ctx.runId ?? runId ?? '',
    slotId: slotId ?? null,
  }));
}

function pickDefaultNativeWorker(
  tabs: readonly SplitViewNativeWorkerTab[],
  contexts: readonly AgentContext[],
  slotId: string | undefined,
): NativeWorkerViewTarget | undefined {
  if (tabs.length === 0) return undefined;
  const scopedContexts = slotId ? contexts.filter((ctx) => ctx.slotId === slotId) : contexts;
  const nativeTabIds = new Set(tabs.map((tab) => tab.target.contextId));
  const tmuxContexts = scopedContexts.filter((ctx) => !nativeTabIds.has(ctx.id));

  const liveTabs = tabs.filter((tab) => nativeWorkerTargetLive(tab.target));
  const workingNative = liveTabs.find((tab) => {
    const ctx = scopedContexts.find((candidate) => candidate.id === tab.target.contextId);
    return ctx?.status === 'working';
  });
  if (workingNative) return workingNative.target;

  // In mixed tmux+native runs, never hide an actively working tmux worker behind an idle live native lease.
  if (tmuxContexts.some((ctx) => ctx.status === 'working')) return undefined;
  if (liveTabs.length > 0) return liveTabs[0]?.target;

  return tmuxContexts.length === 0 ? tabs[0]?.target : undefined;
}

/**
 * Resolve which terminal target (native conversation vs tmux pane) a Sessions split-view
 * tile should attach to. When no explicit context has been selected yet (e.g. after clicking
 * "Active Runs"), live native worker tabs take precedence on native runs so they open their
 * live conversation directly instead of attempting a failing tmux `terminal.subscribe`.
 * Without an explicit user selection, the default tracks whichever worker is currently active.
 */
export function resolveSplitViewContextSelection(
  input: ResolveSplitViewContextInput,
): SplitViewContextSelection {
  const { runId, slotId, selectedContextId, hashContextId = '' } = input;
  const contexts = effectiveContexts(input.contexts, input.slots, runId, slotId);
  const tabs = nativeWorkerTabs(contexts, slotId || undefined);
  const bareSession = selectedContextId === '';

  if (bareSession) {
    return { tabs, nativeWorker: undefined, contextId: '', role: '', bareSession: true };
  }

  const explicitContextId = selectedContextId ?? hashContextId;
  if (explicitContextId) {
    const explicitNative = tabs.find((tab) => tab.target.contextId === explicitContextId)?.target;
    if (explicitNative) {
      return { tabs, nativeWorker: explicitNative, contextId: '', role: '', bareSession: false };
    }
    const context = contexts.find((candidate) => candidate.id === explicitContextId);
    return {
      tabs,
      nativeWorker: undefined,
      contextId: explicitContextId,
      role: context?.role ?? '',
      bareSession: false,
    };
  }

  const defaultNative = pickDefaultNativeWorker(tabs, contexts, slotId || undefined);
  return {
    tabs,
    nativeWorker: defaultNative,
    contextId: '',
    role: '',
    bareSession: false,
  };
}
