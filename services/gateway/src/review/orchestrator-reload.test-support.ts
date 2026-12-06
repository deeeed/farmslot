import { mock } from 'node:test';

// Topological bottom-up order of the decomposed review orchestrator graph.
// When a test imports modules (such as runs/store.js) that transitively preload
// review/orchestrator.js before mock.module() hooks are registered, reloading each
// layer in dependency order ensures every submodule binds to the test's mocks.
const ORCHESTRATOR_GRAPH_MODULES = [
  '../host-services/review-slot-ops.js',
  './orchestrator/types.js',
  './orchestrator/policy.js',
  './orchestrator/fix-signals.js',
  './orchestrator/fix-session.js',
  './orchestrator/worker-relaunch.js',
  './orchestrator/fix-prompt-recovery.js',
  './orchestrator/fix-feedback-setup.js',
  './orchestrator/fix-feedback.js',
  './orchestrator/retry-deps.js',
  './orchestrator/fix-completion.js',
  './orchestrator/retry-delivery.js',
  './orchestrator/retry-rereview.js',
  './orchestrator/retry-loop.js',
  './orchestrator/fix-recovery-state.js',
  './orchestrator/fix-recovery-wait.js',
  './orchestrator/fix-recovery-rereview.js',
  './orchestrator/fix-recovery.js',
  './orchestrator/execute-plan.js',
  './orchestrator/execute.js',
] as const;

const reloadedByTag = new Map<string, Promise<typeof import('./orchestrator.js')>>();

export function reloadReviewOrchestratorForTest(
  tag: string,
): Promise<typeof import('./orchestrator.js')> {
  const existing = reloadedByTag.get(tag);
  if (existing) return existing;
  const loading = (async () => {
    for (const specifier of ORCHESTRATOR_GRAPH_MODULES) {
      const fresh = (await import(new URL(`${specifier}?${tag}`, import.meta.url).href)) as Record<
        string,
        unknown
      >;
      mock.module(specifier, { namedExports: { ...fresh } });
    }
    const facade = (await import(
      new URL(`./orchestrator.js?${tag}`, import.meta.url).href
    )) as typeof import('./orchestrator.js');
    mock.module('./orchestrator.js', { namedExports: { ...facade } });
    return facade;
  })();
  reloadedByTag.set(tag, loading);
  return loading;
}
