import type {
  CopilotConfigureParams,
  CopilotConfigureResult,
  CopilotMemoryAppendParams,
  CopilotMemoryAppendResult,
  CopilotMemoryGetResult,
  CopilotMemorySetParams,
  CopilotMemorySetResult,
  CopilotSoulGetResult,
  CopilotSoulSetParams,
  CopilotSoulSetResult,
  CopilotStartParams,
  CopilotStartResult,
  CopilotStatusResult,
  CopilotStopParams,
  CopilotStopResult,
} from '@farmslot/protocol';

import { getCopilotRuntime } from '../copilot-runtime/controller.js';

export function copilotStatus(): Promise<CopilotStatusResult> {
  return getCopilotRuntime().status();
}

export function copilotConfigure(
  params: CopilotConfigureParams,
  authorize?: () => void,
): Promise<CopilotConfigureResult> {
  return getCopilotRuntime().configure(params, authorize);
}

export function copilotStart(
  params: CopilotStartParams = {},
  authorize?: () => void,
): Promise<CopilotStartResult> {
  return getCopilotRuntime().start(params, authorize);
}

export function copilotStop(
  params: CopilotStopParams = {},
  authorize?: () => void,
): Promise<CopilotStopResult> {
  return getCopilotRuntime().stop(params, authorize);
}

export function copilotSoulGet(): Promise<CopilotSoulGetResult> {
  return getCopilotRuntime().getSoul();
}

export function copilotSoulSet(
  params: CopilotSoulSetParams,
  authorize?: () => void,
): Promise<CopilotSoulSetResult> {
  return getCopilotRuntime().setSoul(params, authorize);
}

export function copilotMemoryGet(): Promise<CopilotMemoryGetResult> {
  return getCopilotRuntime().getMemory();
}

export function copilotMemorySet(
  params: CopilotMemorySetParams,
  authorize?: () => void,
): Promise<CopilotMemorySetResult> {
  return getCopilotRuntime().setMemory(params, authorize);
}

export function copilotMemoryAppend(
  params: CopilotMemoryAppendParams,
  authorize?: () => void,
): Promise<CopilotMemoryAppendResult> {
  return getCopilotRuntime().appendMemory(params, authorize);
}
