import assert from 'node:assert/strict';
import test from 'node:test';

import {
  sectionForHash,
  SectionRouteMemory,
  stripShellGlobalParams,
} from './section-route-memory.js';
import type { BrowserStorageLike } from './storage.js';

function createMemoryStorage(): BrowserStorageLike & { dump(): Record<string, string> } {
  const store = new Map<string, string>();
  return {
    getItem(key: string): string | null {
      return store.get(key) ?? null;
    },
    setItem(key: string, value: string): void {
      store.set(key, value);
    },
    removeItem(key: string): void {
      store.delete(key);
    },
    dump(): Record<string, string> {
      return Object.fromEntries(store);
    },
  };
}

test('sectionForHash maps top-level sections, aliases, and nested detail routes', () => {
  assert.equal(sectionForHash('#fleet?group=project'), 'fleet');
  assert.equal(sectionForHash('#slot/slot-1?activity=info'), 'fleet');
  assert.equal(sectionForHash('#runs?runsTab=all'), 'runs');
  assert.equal(sectionForHash('#sessions?kind=run&runsTab=all'), 'runs');
  assert.equal(sectionForHash('#sessions?kind=run&facet=runs'), 'terminal');
  assert.equal(sectionForHash('#run/run-42?tab=evidence'), 'runs');
  assert.equal(sectionForHash('#family/fam-7?run=run-42'), 'runs');
  assert.equal(sectionForHash('#runs/compare?a=r1&b=r2'), 'runs');
  assert.equal(sectionForHash('#prs?prSort=updated'), 'prs');
  assert.equal(sectionForHash('#plan?tab=graph&graph=wg_1'), 'plan');
  assert.equal(sectionForHash('#roadmap?item=rm_1'), 'roadmap');
  assert.equal(sectionForHash('#backlog?item=bl_1'), 'backlog');
  assert.equal(sectionForHash('#work-graphs?graph=wg_1'), 'work-graphs');
  assert.equal(sectionForHash('#dispatch'), 'dispatch');
  assert.equal(sectionForHash('#devices'), 'devices');
  assert.equal(sectionForHash('#config/pool/box1'), 'config');
  assert.equal(sectionForHash('#terminal?view=new'), 'terminal');
  assert.equal(sectionForHash('#terminal/slot-1'), 'terminal');
  assert.equal(sectionForHash('#sessions/slot-1'), 'terminal');
  assert.equal(sectionForHash('#copilot'), 'copilot');
  assert.equal(sectionForHash('#drops?q=board'), 'drops');
  assert.equal(sectionForHash('#clipboard?q=board'), 'drops');
  assert.equal(sectionForHash('#decisions?gate=g-1'), 'decisions');
  assert.equal(sectionForHash('#evals?tab=bench'), 'evals');
  assert.equal(sectionForHash('#finetune?tab=sft'), 'finetune');
  assert.equal(sectionForHash('#analytics'), 'analytics');
  assert.equal(sectionForHash('#intelligence'), 'intelligence');
  assert.equal(sectionForHash('#violations'), 'intelligence');
  assert.equal(sectionForHash('#doctor'), 'doctor');

  assert.equal(sectionForHash(''), null);
  assert.equal(sectionForHash('#onboarding'), null);
  assert.equal(sectionForHash('#native?sessionId=s1&executionNodeId=local'), null);
  assert.equal(sectionForHash('#dev/fleet?capture=1'), null);
});

test('stripShellGlobalParams removes global filters and sidebar state while keeping route-local toggles', () => {
  assert.equal(
    stripShellGlobalParams(
      '#sessions?kind=run&runsTab=all&projects=alpha&machines=box1&panels=sidebar,monitor-details&sidebarWidth=320&sharedView=1',
    ),
    '#sessions?kind=run&runsTab=all&panels=monitor-details',
  );
  assert.equal(
    stripShellGlobalParams('#fleet?projects=alpha&panels=sidebar&sidebarWidth=280'),
    '#fleet',
  );
  assert.equal(stripShellGlobalParams('#fleet?panels=!sidebar&q=worker'), '#fleet?q=worker');
  assert.equal(
    stripShellGlobalParams('#config/settings?setting=chat.composer.delivery'),
    '#config/settings',
  );
});

test('SectionRouteMemory persists per-section routes in sessionStorage scoped by workspace', () => {
  const storage = createMemoryStorage();
  const memory = new SectionRouteMemory({ storage, resolveScope: () => 'ws-a' });

  memory.record(
    '#sessions?kind=run&runsTab=all&q=deploy&projects=alpha&panels=sidebar&sidebarWidth=300',
  );
  memory.record('#plan?tab=graph&graph=wg_1&machines=box1');

  assert.equal(memory.get('runs'), '#sessions?kind=run&runsTab=all&q=deploy');
  assert.equal(memory.get('plan'), '#plan?tab=graph&graph=wg_1');
  assert.equal(memory.get('runs', 'ws-b'), null);

  // Recording a clean section root clears previously stored sub-state for that section.
  memory.record('#terminal?view=new');
  memory.record('#terminal?projects=beta&panels=sidebar');
  assert.equal(memory.get('terminal'), null);
  assert.equal(memory.get('plan'), '#plan?tab=graph&graph=wg_1');
});

test('SectionRouteMemory resolves cross-section restore and active-section escape-hatch reset', () => {
  const storage = createMemoryStorage();
  const memory = new SectionRouteMemory({ storage, resolveScope: () => 'ws-a' });

  memory.record('#sessions?kind=run&runsTab=all&q=deploy');
  memory.record('#plan?tab=ideas&item=rm_1');

  // Switching from Fleet or Sessions back to Runs restores the filters left there.
  for (const from of ['#fleet?projects=alpha', '#terminal/slot-1'])
    assert.equal(
      memory.resolveSidebarTarget('runs', from),
      '#sessions?kind=run&runsTab=all&q=deploy',
    );
  // Sessions is one click away from Runs and never reopens the run list.
  assert.equal(
    memory.resolveSidebarTarget('terminal', '#sessions?kind=run&runsTab=all&q=deploy'),
    '#terminal',
  );

  // Re-clicking Runs resets it to the clean list and clears its memory.
  assert.equal(
    memory.resolveSidebarTarget('runs', '#sessions?kind=run&runsTab=all&q=deploy&projects=alpha'),
    '#runs',
  );
  assert.equal(memory.get('runs'), null);

  // Clicking active section plan when commitReset=false (middle/cmd click) keeps memory intact.
  assert.equal(
    memory.resolveSidebarTarget('plan', '#plan?tab=ideas&item=rm_1', { commitReset: false }),
    '#plan',
  );
  assert.equal(memory.get('plan'), '#plan?tab=ideas&item=rm_1');

  // A run's own page counts as inside Runs, so clicking Runs resets it too.
  memory.record('#run/r1?tab=evidence');
  assert.equal(memory.resolveSidebarTarget('runs', '#run/r1?tab=evidence'), '#runs');
  assert.equal(memory.get('runs'), null);
});

test('SectionRouteMemory falls back to in-memory Map when sessionStorage is unavailable or throws', () => {
  const noStorage = new SectionRouteMemory({ storage: null, resolveScope: () => 'ws-mem' });
  noStorage.record('#drops?q=report&projects=alpha');
  assert.equal(noStorage.get('drops'), '#drops?q=report');
  noStorage.clear('drops');
  assert.equal(noStorage.get('drops'), null);

  const throwingStorage: BrowserStorageLike = {
    getItem() {
      throw new Error('denied');
    },
    setItem() {
      throw new Error('quota');
    },
    removeItem() {
      throw new Error('denied');
    },
  };
  const resilient = new SectionRouteMemory({
    storage: throwingStorage,
    resolveScope: () => 'ws-err',
  });
  resilient.record('#finetune?tab=dpo&machines=box1');
  assert.equal(resilient.get('finetune'), '#finetune?tab=dpo');
});

test('SectionRouteMemory ignores corrupt or cross-section entries in storage', () => {
  const storage = createMemoryStorage();
  storage.setItem(
    'farmslot:section-route-memory:v1:ws-corrupt',
    JSON.stringify({
      runs: '#fleet?q=wrong-section',
      terminal: '#sessions?kind=run&runsTab=all',
      plan: '#plan?tab=graph&projects=stale',
      unknown: '#unknown',
    }),
  );
  const memory = new SectionRouteMemory({ storage, resolveScope: () => 'ws-corrupt' });
  assert.equal(memory.get('runs'), null);
  assert.equal(memory.get('terminal'), null);
  assert.equal(memory.get('plan'), '#plan?tab=graph');
});
