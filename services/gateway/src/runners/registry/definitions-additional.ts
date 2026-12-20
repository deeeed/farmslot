import path from 'node:path';

import { CLAUDE_ACP_EFFORTS } from '@farmslot/agent-runtime/native/claude-acp';
import {
  DEFAULT_CLAUDE_MODEL,
  DEFAULT_PI_MODEL,
  isPiThinkingLevel,
  RUNNER_MOBILE_KEY_PROFILES,
} from '@farmslot/protocol';

import { piProviderEnvironment } from '../../../../../scripts/runners/pi-farmslot-providers.mjs';
import { piDebriefRoute, projectPiDebriefText } from '../debrief-context.js';
import { resolvePiBinary, resolvePiModel } from '../launch-command.js';
import {
  parseAntigravityModelCatalog,
  parseOpenCodeModelList,
  parsePiModelCatalog,
} from '../model-catalog.js';
import { buildPiAuthCheckCommand, buildPiModelCatalogCommand } from '../runner-observability.js';
import { runnerSessionUsageProviders } from '../session-usage-provider.js';

import { blindProviderEnvironment, type RunnerDefinition } from './types.js';

export const PI_RUNNER_DEFINITION: RunnerDefinition = {
  reviewResumeEnvironment: () => ['PI_CODING_AGENT_DIR'],
  usesObservabilityBundle: true,
  reviewObservabilityDir: (taskDir) => path.posix.join(taskDir, '.observability'),
  id: 'pi',
  harnessProfile: {
    id: 'pi-stock',
    runner: 'pi',
    label: 'Pi (Stock)',
    capabilities: {
      subagents: false,
      planMode: false,
      compactionGuard: false,
      structuredTools: true,
      mcp: false,
      nativeChat: true,
    },
  },
  debriefModelRoute: piDebriefRoute,
  debriefText: projectPiDebriefText,
  blindModelEnvironment: (model, environment) => {
    const selected = resolvePiModel(model);
    return [
      ...new Set([
        ...blindProviderEnvironment(selected),
        ...piProviderEnvironment(selected, environment),
      ]),
    ];
  },
  sessionContinuation: {
    native: true,
    terminal: {
      // `--session <path|id>`: the saved file when we have it. pi's session
      // identity is the file stem, which it cannot resolve as either form.
      args: (sessionId, sessionPath) => ['--session', sessionPath ?? sessionId],
      sessionReference: 'path',
      workspace: 'retained',
    },
  },
  requiresInitialPromptAck: true,
  nativeTransport: 'pi-rpc',
  nativeChoices: {
    models: [],
    defaultModel: resolvePiModel(DEFAULT_PI_MODEL),
    modes: ['default'],
  },
  authCheck: (vars, model) =>
    buildPiAuthCheckCommand(vars, resolvePiBinary(vars.piPath), resolvePiModel(model)),
  defaultLaunchMode: 'interactive',
  headlessPrintExecutables: ['pi'],
  headlessPrintFlags: ['-p', '--print'],
  headlessPrintPath: 'piPath',
  headlessPrintEntrypoints: [
    '@mariozechner/pi-coding-agent/dist/cli.js',
    '@earendil-works/pi-coding-agent/dist/cli.js',
  ],
  processMatchers: ['(^|/)pi($| )', 'pi-coding-agent'],
  supportsInteractivePrompt: true,
  needsPostLaunchPrompt: false,
  resolvesPreTaskLaunchBlockers: false,
  supportsTmuxNudges: true,
  interruptKeys: ['C-c'],
  continueCommand: null,
  contextResetCommand: null,
  persistsSessionFiles: true,
  sessionArchive: 'jsonl',
  sessionPortability: 'workspace',
  gracefulExit: null,
  // Pi receives each task through its startup extension.
  retainedSessionHandoff: 'argv-relaunch',
  supportsExactSessionDelivery: true,
  requiresBusyComposerPoll: false,
  promptSubmitKey: 'Enter',
  flagsByTier: { sandboxed: [], 'full-auto': [], dangerous: [] },
  defaultSafetyTier: 'sandboxed',
  defaultModel: DEFAULT_PI_MODEL,
  modelCatalog: {
    nodeCommand: 'pi',
    slotPathKey: 'piPath',
    args: ['--list-models'],
    parse: parsePiModelCatalog,
    resolveModel: resolvePiModel,
    buildCommand: buildPiModelCatalogCommand,
  },
  acceptsEffort: (_model, effort) => isPiThinkingLevel(effort.trim().toLowerCase()),
  acceptsModel: (model) => model === 'unknown' || (model?.trim().length ?? 0) > 0,
  observabilityScope: 'event-driven',
  sessionUsageProvider: runnerSessionUsageProviders.get('pi') ?? null,
  mobileKeyProfile: RUNNER_MOBILE_KEY_PROFILES.pi,
};

export const OPENCODE_RUNNER_DEFINITION: RunnerDefinition = {
  reviewResumeEnvironment: () => [
    'OPENCODE_CONFIG',
    'OPENCODE_CONFIG_DIR',
    'OPENCODE_CONFIG_CONTENT',
    'OPENCODE_AUTH_CONTENT',
    'XDG_CONFIG_HOME',
    'XDG_DATA_HOME',
    'XDG_CACHE_HOME',
    'XDG_STATE_HOME',
  ],
  id: 'opencode',
  harnessProfile: {
    id: 'opencode-official',
    runner: 'opencode',
    label: 'OpenCode',
    capabilities: {
      subagents: true,
      planMode: false,
      compactionGuard: true,
      structuredTools: true,
      mcp: true,
      nativeChat: true,
    },
  },
  blindModelEnvironment: (model) => blindProviderEnvironment(model ?? ''),
  sessionContinuation: { native: true, terminal: null },
  nativeTransport: 'opencode-acp',
  nativeChoices: { models: [], modes: ['default'] },
  modelCatalog: {
    nodeCommand: 'opencode',
    slotPathKey: 'opencodePath',
    args: ['models'],
    parse: parseOpenCodeModelList,
  },
  defaultLaunchMode: 'exec',
  processMatchers: ['opencode'],
  supportsInteractivePrompt: false,
  needsPostLaunchPrompt: false,
  resolvesPreTaskLaunchBlockers: false,
  supportsTmuxNudges: false,
  interruptKeys: [],
  continueCommand: null,
  contextResetCommand: null,
  persistsSessionFiles: false,
  sessionArchive: 'none',
  sessionPortability: 'workspace',
  gracefulExit: null,
  retainedSessionHandoff: 'unsupported',
  supportsExactSessionDelivery: false,
  requiresBusyComposerPoll: false,
  promptSubmitKey: 'Enter',
  flagsByTier: { sandboxed: [], 'full-auto': [], dangerous: [] },
  defaultSafetyTier: 'sandboxed',
  defaultModel: null,
  acceptsModel: () => true,
  observabilityScope: 'none',
  sessionUsageProvider: null,
  mobileKeyProfile: null,
};

export const NONE_RUNNER_DEFINITION: RunnerDefinition = {
  id: 'none',
  harnessProfile: {
    id: 'none',
    runner: 'none',
    label: 'None',
    capabilities: {
      subagents: false,
      planMode: false,
      compactionGuard: false,
      structuredTools: false,
      mcp: false,
      nativeChat: false,
    },
  },
  sessionContinuation: { native: false, terminal: null },
  defaultLaunchMode: 'exec',
  processMatchers: [],
  supportsInteractivePrompt: false,
  needsPostLaunchPrompt: false,
  resolvesPreTaskLaunchBlockers: false,
  supportsTmuxNudges: false,
  interruptKeys: [],
  continueCommand: null,
  contextResetCommand: null,
  persistsSessionFiles: false,
  sessionArchive: 'none',
  sessionPortability: 'workspace',
  gracefulExit: null,
  retainedSessionHandoff: 'unsupported',
  supportsExactSessionDelivery: false,
  requiresBusyComposerPoll: false,
  promptSubmitKey: 'Enter',
  flagsByTier: { sandboxed: [], 'full-auto': [], dangerous: [] },
  defaultSafetyTier: 'sandboxed',
  defaultModel: null,
  acceptsModel: () => true,
  observabilityScope: 'none',
  sessionUsageProvider: null,
  mobileKeyProfile: null,
};

export const SCRIPTED_RUNNER_DEFINITION: RunnerDefinition = {
  id: 'scripted',
  harnessProfile: {
    id: 'scripted',
    runner: 'scripted',
    label: 'Scripted',
    capabilities: {
      subagents: false,
      planMode: false,
      compactionGuard: false,
      structuredTools: false,
      mcp: false,
      nativeChat: false,
    },
  },
  sessionContinuation: { native: false, terminal: null },
  deliverPrompt: async (options) =>
    (await import('../scripted-session.js')).deliverScriptedPrompt(options),
  teardownSettleMs: 0,
  roleWindowStartupSettleMs: 0,
  // Receipt IO must not preload resource-control consumers during registry initialization.
  taskProgress: async (input) =>
    (await import('../scripted-progress.js')).readScriptedCommandProgress(input),
  defaultLaunchMode: 'exec',
  processMatchers: ['farmslot scripted-runner', 'scripted-runner'],
  supportsInteractivePrompt: false,
  needsPostLaunchPrompt: false,
  resolvesPreTaskLaunchBlockers: false,
  supportsTmuxNudges: false,
  interruptKeys: [],
  continueCommand: null,
  contextResetCommand: null,
  persistsSessionFiles: false,
  sessionArchive: 'none',
  sessionPortability: 'workspace',
  gracefulExit: null,
  retainedSessionHandoff: 'unsupported',
  supportsExactSessionDelivery: false,
  requiresBusyComposerPoll: false,
  promptSubmitKey: 'Enter',
  flagsByTier: { sandboxed: [], 'full-auto': [], dangerous: [] },
  defaultSafetyTier: 'sandboxed',
  defaultModel: null,
  acceptsModel: () => true,
  observabilityScope: 'none',
  sessionUsageProvider: null,
  mobileKeyProfile: null,
};

export const SCRIPTED_INTERACTIVE_RUNNER: RunnerDefinition = {
  ...SCRIPTED_RUNNER_DEFINITION,
  supportsInteractivePrompt: true,
  observabilityScope: 'event-driven',
  feedbackTiming: {
    launchMs: 50,
    inactivityMs: 5000,
    pollMs: 10,
    retryMs: 10,
    retryWindowMs: 5000,
  },
};

export function buildClaudeAcpDefinition(claude: RunnerDefinition): RunnerDefinition {
  return {
    // Terminal capabilities fail closed; the native adapter owns conversation recovery.
    ...NONE_RUNNER_DEFINITION,
    defaultModel: DEFAULT_CLAUDE_MODEL,
    acceptsModel: claude.acceptsModel,
    sessionUsageProvider: claude.sessionUsageProvider,
    sessionContinuation: { native: true, terminal: null },
    id: 'claude-acp',
    personalSeat: claude.personalSeat,
    harnessProfile: {
      id: 'claude-acp',
      runner: 'claude-acp',
      label: 'Claude ACP',
      capabilities: {
        subagents: true,
        planMode: true,
        compactionGuard: true,
        structuredTools: true,
        mcp: true,
        nativeChat: true,
      },
    },
    blindModelEnvironment: claude.blindModelEnvironment,
    blindReadiness: claude.blindReadiness,
    nativeTransport: 'acp',
    nativeOnly: true,
    nativeChoices: {
      models: ['sonnet', 'opus', 'haiku'],
      modes: ['default', 'plan'],
      efforts: [...CLAUDE_ACP_EFFORTS],
      defaultEffort: null,
    },
    supportsInteractivePrompt: false,
    supportsTmuxNudges: false,
    resolvesPreTaskLaunchBlockers: false,
    processMatchers: ['claude-agent-acp'],
    requiresExplicitTerminationIdentity: true,
    flagsByTier: { sandboxed: [], 'full-auto': [], dangerous: [] },
    acceptsEffort: (_model, effort) => CLAUDE_ACP_EFFORTS.includes(effort),
  };
}

export const ANTIGRAVITY_RUNNER_DEFINITION: RunnerDefinition = {
  id: 'antigravity',
  personalSeat: { vendor: 'antigravity', offered: true },
  harnessProfile: {
    id: 'antigravity-official',
    runner: 'antigravity',
    label: 'Antigravity',
    capabilities: {
      subagents: true,
      planMode: true,
      compactionGuard: true,
      structuredTools: true,
      mcp: true,
      nativeChat: true,
    },
  },
  // The native journal is the transcript: the ACP adapter records each turn's usage there.
  sessionUsageProvider: runnerSessionUsageProviders.get('antigravity') ?? null,
  reviewResumeEnvironment: () => ['HOME', 'FARMSLOT_AGY_EXECUTABLE'],
  // Its Google login is in the macOS keychain, which a blind capsule denies.
  blindModelEnvironment: () => ['GEMINI_API_KEY'],
  blindReadiness: { authEnvironment: ['GEMINI_API_KEY'] },
  sessionContinuation: {
    native: true,
    terminal: {
      args: (sessionId) => ['--resume', sessionId],
      workspace: 'current',
    },
  },
  nativeTransport: 'acp',
  nativeChoices: {
    models: [],
    modes: ['default', 'plan'],
  },
  modelCatalog: {
    nodeCommand: 'agy',
    slotPathKey: 'antigravityPath',
    args: ['models'],
    parse: parseAntigravityModelCatalog,
    flatCatalog: true,
    strictAccountCatalog: true,
  },
  defaultLaunchMode: 'interactive',
  headlessPrintExecutables: ['agy'],
  headlessPrintFlags: ['-p', '--print', '--prompt'],
  headlessPrintPath: 'antigravityPath',
  processMatchers: ['(^|/)agy($| )'],
  supportsInteractivePrompt: true,
  supportsInitialPromptArg: true,
  needsPostLaunchPrompt: false,
  resolvesPreTaskLaunchBlockers: false,
  supportsTmuxNudges: true,
  interruptKeys: ['C-c'],
  continueCommand: null,
  contextResetCommand: null,
  persistsSessionFiles: false,
  sessionArchive: 'none',
  sessionPortability: 'workspace',
  gracefulExit: null,
  retainedSessionHandoff: 'resume-with-prompt',
  supportsExactSessionDelivery: false,
  requiresBusyComposerPoll: false,
  promptSubmitKey: 'Enter',
  flagsByTier: {
    sandboxed: ['--sandbox'],
    'full-auto': ['--sandbox', '--dangerously-skip-permissions'],
    dangerous: ['--dangerously-skip-permissions'],
  },
  ownSandboxTiers: ['sandboxed', 'full-auto'],
  defaultSafetyTier: 'sandboxed',
  defaultModel: null,
  acceptsModel: (model) => model === 'unknown' || (model?.trim().length ?? 0) > 0,
  observabilityScope: 'pane-only',
  mobileKeyProfile: null,
};
