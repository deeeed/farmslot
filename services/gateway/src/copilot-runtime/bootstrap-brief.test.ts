import assert from 'node:assert/strict';
import test from 'node:test';

import { SETTING_KEYS, validateInteractiveCard } from '@farmslot/protocol';

import { buildCopilotBootstrapBrief, sanitizeRepoIdentity } from './bootstrap-brief.js';
import { DEFAULT_COPILOT_SOUL } from './soul.js';
import { testCheckout } from './test-helpers.js';

test('slim CLI-first bootstrap brief includes soul, CLI directory, cards, and excludes secrets and static dumps', () => {
  const brief = buildCopilotBootstrapBrief({
    generatedAt: '2026-12-02T00:00:00.000Z',
    gatewayPort: '8844',
    soul: '# Custom Soul\nKeep replies crisp. secret=ghp_12345678901234567890',
    runtime: {
      runner: 'pi',
      model: 'localsparks/DeepSeek-V4.1-Flash-1017-s1234',
      safetyTier: 'sandboxed',
      nativeSession: { sessionId: 'singleton', executionNodeId: 'local' },
    },
    checkout: testCheckout('/operator/farmslot'),
    savedMemory: 'saved memory token=ghp_99999999999999999999',
    monitoringPaths: {
      home: '/home/operator/.farmslot',
      logsDir: '/home/operator/.farmslot/state/logs',
      extraLogDirs: [],
      runArchiveDir: '/home/operator/.farmslot/data/run-archive',
      copilotRuntimeDir: '/home/operator/.farmslot/state/copilot-runtime',
      projectsDir: '/home/operator/.farmslot/projects',
      poolDir: '/home/operator/.farmslot/pool',
    },
    projectsIndex: [
      {
        name: 'farmslot-farm',
        configPath: '/home/operator/.farmslot/projects/farmslot-farm/project.json',
        repoIdentity: 'https://operator:supersecret@github.com/deeeed/farmslot.git',
      },
      {
        name: 'farmslot-farm',
        configPath: '/home/operator/.farmslot/projects/farmslot-farm/project.json',
      },
    ],
  });

  // Keeps the slim boot sections only.
  for (const heading of [
    'Bundled Co-Pilot Playbook',
    'Operator Custom Instructions \\(SOUL\\.md\\)',
    'Runtime identity',
    'Authority rules',
    'Checkout state',
    'Saved Co-Pilot memory',
    'Monitoring and log paths',
    'Direct CLI tool directory',
    'Interactive operator cards \\(farmslot-card\\)',
  ]) {
    assert.match(brief, new RegExp(`## ${heading}`));
  }

  // Static stale dumps are gone.
  for (const removed of [
    '## Operator snapshot',
    '## Full agent-role inventory',
    '## Fleet and host workload pressure',
    '## Pending decisions',
    '## Backlog and dispatch queue',
    '## PR and review state',
    '## Recipe executions',
    '## Prepare and dev-server activity',
    '## Observer evidence',
    '## Current Command Center screen evidence',
    '## Farm and project monitoring map',
  ]) {
    assert.ok(!brief.includes(removed), `expected removed static dump heading ${removed}`);
  }

  // Bundled playbook first, then the redacted operator layer, both right near the top.
  const soulIdx = brief.indexOf('## Bundled Co-Pilot Playbook');
  const customIdx = brief.indexOf('## Operator Custom Instructions (SOUL.md)');
  const runtimeIdx = brief.indexOf('## Runtime identity');
  assert.ok(soulIdx > 0 && customIdx > soulIdx && customIdx < runtimeIdx);
  assert.ok(brief.includes(DEFAULT_COPILOT_SOUL.trim()));
  assert.ok(brief.indexOf('Keep replies crisp') > customIdx);
  assert.match(brief, /specialize or override the bundled default/);
  assert.match(brief, /"workerCallback": "farmslot chat send copilot --queue --message/);
  // Weekly limits for every host and provider are one command away.
  assert.match(brief, /"command": "farmslot --url \S+ --json quota"/);
  assert.doesNotMatch(brief, /ghp_/);
  assert.doesNotMatch(brief, /supersecret/);
  assert.match(brief, /\[REDACTED\]/);

  // Explicit --url routing without env -u GW_URL boilerplate, and lock-free/no-fetch diff guidance.
  assert.doesNotMatch(brief, /env -u GW_URL FARMSLOT_HOME=/);
  assert.doesNotMatch(brief, /rpc git\.status/);
  assert.match(brief, /FARMSLOT_HOME and FARMSLOT_URL are pre-configured/);
  assert.match(brief, /"localGatewayUrl": "ws:\/\/localhost:8844"/);
  assert.match(
    brief,
    /"rpcTemplate": "farmslot --url ws:\/\/localhost:8844 --json rpc <method> '<json>'"/,
  );
  assert.match(brief, /farmslot --url ws:\/\/localhost:8844 --json rpc operator\.snapshot '\{\}'/);
  assert.match(brief, /farmslot --url ws:\/\/localhost:8844 --json rpc run\.contextBundle/);
  assert.match(brief, /farmslot --url ws:\/\/localhost:8844 --json rpc run\.recoveryProposal/);
  assert.match(brief, /farmslot --url ws:\/\/localhost:8844 --json rpc decision\.list '\{\}'/);
  assert.match(brief, /farmslot --url ws:\/\/localhost:8844 --json rpc prRules\.list '\{\}'/);
  assert.match(brief, /farmslot --url ws:\/\/localhost:8844 --json rpc pr\.list '\{\}'/);
  assert.match(brief, /farmslot --url ws:\/\/localhost:8844 --json rpc run\.recipeRunsForRun/);
  assert.match(
    brief,
    /farmslot --url ws:\/\/localhost:8844 --json rpc git\.branchDiff.*refs\/remotes\/origin\/main/,
  );
  assert.match(
    brief,
    /farmslot --url ws:\/\/localhost:8844 --json rpc native\.session\.list '\{\}'/,
  );
  assert.match(brief, /farmslot --url ws:\/\/localhost:8844 --json rpc gateway\.doctor '\{\}'/);
  assert.match(brief, /farmslot --url ws:\/\/localhost:8844 --json rpc node\.health\.all '\{\}'/);
  assert.match(brief, /farmslot --url ws:\/\/localhost:8844 --json rpc copilot\.status '\{\}'/);
  assert.match(brief, /farmslot --url ws:\/\/localhost:8844 --json rpc fleet\.status '\{\}' \| jq/);
  assert.match(brief, /NEVER run `find` across `~\/dev\/\*`/);
  assert.match(brief, /NEVER dump unfiltered `run\.list` or `fleet\.status` to stdout/);

  // Projects index is compact and deduplicated.
  const projectMatches = brief.match(/farmslot-farm \| config:/g) ?? [];
  assert.equal(projectMatches.length, 1);
  assert.match(brief, /https:\/\/github\.com\/deeeed\/farmslot\.git/);
  assert.match(
    brief,
    /"soulPath": "\/home\/operator\/\.farmslot\/state\/copilot-runtime\/SOUL\.md"/,
  );
  assert.match(
    brief,
    /"skillPath": "\/operator\/farmslot\/\.agents\/skills\/fs-copilot\/SKILL\.md"/,
  );

  // Entire slim brief stays compact.
  assert.ok(brief.length < 24_000, `expected slim brief < 24 KB, got ${brief.length} chars`);

  // Every interactive card JSON example embedded in the bootstrap brief must pass validateInteractiveCard.
  const cardsSection =
    brief.split('## Interactive operator cards (farmslot-card)')[1]?.split('\n## ')[0] ?? '';
  const jsonStart = cardsSection.indexOf('{');
  const jsonEnd = cardsSection.lastIndexOf('}');
  const parsedCardsDoc = JSON.parse(cardsSection.slice(jsonStart, jsonEnd + 1)) as {
    supportedKinds: Record<string, unknown>;
  };
  const exampleEntries = Object.entries(parsedCardsDoc.supportedKinds);
  assert.equal(exampleEntries.length, 9);
  assert.ok('visual' in parsedCardsDoc.supportedKinds);
  assert.match(brief, /--fs-accent/);
  assert.match(brief, /\/visual/);
  for (const key of SETTING_KEYS) assert.ok(cardsSection.includes(key), key);
  // Preferences are read-only for Co-Pilot: it reads them directly and proposes changes as cards.
  assert.match(brief, /--json rpc operator\.prefs\.get '\{\}'/);
  assert.match(brief, /Never call `operator\.prefs\.set`/);
  assert.doesNotMatch(brief, /rpc operator\.prefs\.set/);
  assert.ok(cardsSection.includes('`chat.composer.shortcut` (default|Enter|Shift+Enter)'));
  for (const [kind, example] of exampleEntries) {
    const validated = validateInteractiveCard(example);
    assert.ok(validated, `bootstrap brief example "${kind}" must be parser-valid`);
  }
});

test('bootstrap brief emits only the bundled playbook and relative skill path when SOUL.md is omitted', () => {
  const brief = buildCopilotBootstrapBrief({
    generatedAt: '2026-12-02T00:00:00.000Z',
    runtime: {
      runner: 'pi',
      model: 'localsparks/DeepSeek-V4.1-Flash-1017-s1234',
      safetyTier: 'sandboxed',
    },
    checkout: { ...testCheckout(''), path: '' },
    savedMemory: 'M'.repeat(25_000),
  });

  assert.ok(brief.includes(`## Bundled Co-Pilot Playbook\n${DEFAULT_COPILOT_SOUL.trim()}`));
  assert.doesNotMatch(brief, /## Operator Custom Instructions/);
  assert.match(brief, /"skillPath": "\.agents\/skills\/fs-copilot\/SKILL\.md"/);
  assert.match(brief, /truncated/);
});

test('sanitizeRepoIdentity strips embedded URL credentials and preserves SSH remotes', () => {
  assert.equal(
    sanitizeRepoIdentity('https://user:pass@github.com/deeeed/farmslot.git'),
    'https://github.com/deeeed/farmslot.git',
  );
  assert.equal(
    sanitizeRepoIdentity('git@github.com:deeeed/farmslot.git'),
    'git@github.com:deeeed/farmslot.git',
  );
  assert.equal(sanitizeRepoIdentity('   '), undefined);
});

test('bootstrap brief injects Operator Memory right after SOUL.md only when enabled and non-empty', () => {
  const baseInput = {
    generatedAt: '2026-12-03T00:00:00.000Z',
    gatewayPort: '8844',
    runtime: {
      runner: 'pi',
      model: 'localsparks/DeepSeek-V4.1-Flash-1017-s1234',
      safetyTier: 'sandboxed',
    },
    checkout: testCheckout('/operator/farmslot'),
    savedMemory: '',
    monitoringPaths: {
      home: '/home/operator/.farmslot',
      logsDir: '/home/operator/.farmslot/state/logs',
      extraLogDirs: [],
      runArchiveDir: '/home/operator/.farmslot/data/run-archive',
      copilotRuntimeDir: '/home/operator/.farmslot/state/copilot-runtime',
      projectsDir: '/home/operator/.farmslot/projects',
      poolDir: '/home/operator/.farmslot/pool',
    },
  };

  // Disabled -> completely omitted even when content exists.
  const disabledBrief = buildCopilotBootstrapBrief({
    ...baseInput,
    operatorMemory: { enabled: false, content: '## Preferences\n- Hidden preference.\n' },
  });
  assert.doesNotMatch(disabledBrief, /## Operator Memory \(Curated\)/);
  assert.doesNotMatch(disabledBrief, /Hidden preference/);
  assert.doesNotMatch(disabledBrief, /MEMORY\.md/);

  // Enabled but empty -> section omitted.
  const emptyBrief = buildCopilotBootstrapBrief({
    ...baseInput,
    operatorMemory: { enabled: true, content: '   \n  ' },
  });
  assert.doesNotMatch(emptyBrief, /## Operator Memory \(Curated\)/);

  // Enabled and non-empty -> injected right after SOUL.md and before Runtime identity, with secret redaction.
  const enabledBrief = buildCopilotBootstrapBrief({
    ...baseInput,
    operatorMemory: {
      enabled: true,
      content: '## Preferences\n- Prefer macpro.\n- leaked sk-1234567890abcdef\n',
    },
  });
  const soulIdx = enabledBrief.indexOf('## Bundled Co-Pilot Playbook');
  const memIdx = enabledBrief.indexOf('## Operator Memory (Curated)');
  const runtimeIdx = enabledBrief.indexOf('## Runtime identity');
  assert.ok(soulIdx > 0 && memIdx > soulIdx && memIdx < runtimeIdx);
  assert.match(enabledBrief, /copilot\.memory\.append/);
  assert.match(enabledBrief, /copilot\.memory\.set/);
  assert.match(enabledBrief, /16 KB max/);
  assert.match(enabledBrief, /ONLY memorize:/);
  assert.match(enabledBrief, /NEVER memorize:/);
  assert.match(enabledBrief, /secrets\/tokens\/credentials/);
  assert.match(
    enabledBrief,
    /Prefer updating\/pruning existing bullets via `copilot\.memory\.set`/,
  );
  assert.match(enabledBrief, /Prefer macpro\./);
  assert.doesNotMatch(enabledBrief, /sk-1234567890abcdef/);
  assert.match(
    enabledBrief,
    /"memoryPath": "\/home\/operator\/\.farmslot\/state\/copilot-runtime\/MEMORY\.md"/,
  );
});

test('bootstrap brief injects ephemeral HANDOVER.md alongside SOUL.md and MEMORY.md with secret redaction', () => {
  const baseInput = {
    generatedAt: '2026-12-03T00:00:00.000Z',
    gatewayPort: '8844',
    runtime: {
      runner: 'pi',
      model: 'localsparks/DeepSeek-V4.1-Flash-1017-s1234',
      safetyTier: 'sandboxed',
    },
    checkout: testCheckout('/operator/farmslot'),
    savedMemory: '',
    monitoringPaths: {
      home: '/home/operator/.farmslot',
      logsDir: '/home/operator/.farmslot/state/logs',
      extraLogDirs: [],
      runArchiveDir: '/home/operator/.farmslot/data/run-archive',
      copilotRuntimeDir: '/home/operator/.farmslot/state/copilot-runtime',
      projectsDir: '/home/operator/.farmslot/projects',
      poolDir: '/home/operator/.farmslot/pool',
    },
  };

  // Omitted when handover is absent or blank.
  const withoutHandover = buildCopilotBootstrapBrief({ ...baseInput, handover: '   \n ' });
  assert.doesNotMatch(
    withoutHandover,
    /## Previous session handover \(active continuity — verify against live RPCs\)/,
  );
  assert.doesNotMatch(withoutHandover, /handoverPath/);

  // Present: injected after Operator Memory and before Runtime identity, redacted and clearly labeled ephemeral.
  const withHandover = buildCopilotBootstrapBrief({
    ...baseInput,
    operatorMemory: { enabled: true, content: '## Preferences\n- Concise replies.\n' },
    handover: [
      '# Previous Session Handover',
      '- Previous session: `sess-old-1`',
      '- Follow up on worker-host slot-2 token ghp_1234567890abcdef1234',
    ].join('\n'),
  });
  const soulIdx = withHandover.indexOf('## Bundled Co-Pilot Playbook');
  const memIdx = withHandover.indexOf('## Operator Memory (Curated)');
  const handoverIdx = withHandover.indexOf(
    '## Previous session handover (active continuity — verify against live RPCs)',
  );
  const runtimeIdx = withHandover.indexOf('## Runtime identity');
  assert.ok(soulIdx > 0 && memIdx > soulIdx && handoverIdx > memIdx && handoverIdx < runtimeIdx);
  assert.match(withHandover, /Ephemeral rollover snapshot/);
  assert.match(withHandover, /Previous session: `sess-old-1`/);
  assert.doesNotMatch(withHandover, /ghp_1234567890abcdef1234/);
  assert.match(withHandover, /\[REDACTED\]/);
  assert.match(
    withHandover,
    /"handoverPath": "\/home\/operator\/\.farmslot\/state\/copilot-runtime\/HANDOVER\.md"/,
  );
});
