import {
  type FailureCategory,
  parseProjectDebriefConfig,
  PHYSICAL_DEVICE_SLOT_POLICIES,
  type PhysicalDeviceSlotPolicy,
  type ProjectConfig,
  type ProjectSlotSelectionConfig,
} from '@farmslot/protocol';

import type { RawProjectJson } from './project-types.js';
import { isPlainObject, trimNonEmptyString } from './validation-helpers.js';

export function normalizeRawProjectBacklog(
  raw: RawProjectJson['backlog'],
): ProjectConfig['backlog'] | undefined {
  if (!isPlainObject(raw)) return undefined;
  const autoDispatch = raw.auto_dispatch;
  return {
    ...(isPlainObject(autoDispatch)
      ? {
          autoDispatch: {
            ...(typeof autoDispatch.enabled === 'boolean' ? { enabled: autoDispatch.enabled } : {}),
          },
        }
      : {}),
  };
}

/** Validate `slot_selection`; absent stays absent and the gateway applies `any`. */
export function normalizeRawSlotSelection(
  raw: unknown,
  projectConfig: string,
): ProjectSlotSelectionConfig | undefined {
  if (raw === undefined) return undefined;
  if (!isPlainObject(raw)) {
    throw new Error(`${projectConfig}: slot_selection must be an object`);
  }
  const physicalDevices = (raw as { physical_devices?: unknown }).physical_devices ?? 'any';
  if (!PHYSICAL_DEVICE_SLOT_POLICIES.includes(physicalDevices as PhysicalDeviceSlotPolicy)) {
    throw new Error(
      `${projectConfig}: slot_selection.physical_devices must be one of: ${PHYSICAL_DEVICE_SLOT_POLICIES.join(', ')}`,
    );
  }
  return { physicalDevices: physicalDevices as PhysicalDeviceSlotPolicy };
}

export function normalizeRawProjectRoadmap(
  raw: RawProjectJson['roadmap'],
): ProjectConfig['roadmap'] | undefined {
  if (!isPlainObject(raw)) return undefined;
  const fields = {
    refinementPrompt: trimNonEmptyString(raw.refinement_prompt),
    refinementPromptPath: trimNonEmptyString(raw.refinement_prompt_path),
    runner: trimNonEmptyString(raw.runner),
    model: trimNonEmptyString(raw.model),
    runnerCommand: trimNonEmptyString(raw.runner_command),
    farmslotCommand: trimNonEmptyString(raw.farmslot_command),
  };
  const entries = Object.entries(fields).filter(([, value]) => value !== undefined);
  if (entries.length === 0) return undefined;
  return Object.fromEntries(entries) as ProjectConfig['roadmap'];
}

export function normalizeRawProjectDebrief(
  raw: RawProjectJson['debrief'],
  projectConfig = 'project.json',
): ProjectConfig['debrief'] | undefined {
  return parseProjectDebriefConfig(raw, projectConfig);
}

function normalizeAutoRecoveryLlm(
  llm: NonNullable<RawProjectJson['auto_recovery']>['llm'],
): NonNullable<ProjectConfig['autoRecovery']>['llm'] | undefined {
  if (!isPlainObject(llm)) return undefined;
  return {
    ...(typeof llm.enabled === 'boolean' ? { enabled: llm.enabled } : {}),
    ...(typeof llm.dailyUsdCap === 'number' && Number.isFinite(llm.dailyUsdCap)
      ? { dailyUsdCap: llm.dailyUsdCap }
      : {}),
    ...(Number.isInteger(llm.timeoutMs) ? { timeoutMs: llm.timeoutMs } : {}),
  };
}

export function normalizeRawProjectAutoRecovery(
  raw: RawProjectJson['auto_recovery'],
): ProjectConfig['autoRecovery'] | undefined {
  if (!isPlainObject(raw)) return undefined;
  const llm = normalizeAutoRecoveryLlm(raw.llm);
  return {
    ...(typeof raw.enabled === 'boolean' ? { enabled: raw.enabled } : {}),
    ...(Number.isInteger(raw.maxAttempts) ? { maxAttempts: raw.maxAttempts } : {}),
    ...(Array.isArray(raw.allowedSteps)
      ? {
          allowedSteps: raw.allowedSteps.filter((v: unknown): v is string => typeof v === 'string'),
        }
      : {}),
    ...(Array.isArray(raw.allowedCategories)
      ? {
          allowedCategories: raw.allowedCategories.filter(
            (v: unknown): v is FailureCategory => typeof v === 'string',
          ),
        }
      : {}),
    ...(Array.isArray(raw.disabled_patterns)
      ? {
          disabledPatterns: raw.disabled_patterns.filter(
            (v: unknown): v is string => typeof v === 'string',
          ),
        }
      : {}),
    ...(llm ? { llm } : {}),
  };
}
