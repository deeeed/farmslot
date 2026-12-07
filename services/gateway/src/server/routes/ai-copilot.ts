// ai-copilot.ts — Finetune, LLM auth/config, assessment, failure triage, chat, copilot, improvement routes

import {
  type AssessmentEvaluationParams,
  type AssessmentFeedbackParams,
  type AssessmentHistoryParams,
  type AssessmentRecordParams,
  type AssessmentReportParams,
  type AssessmentSuggestionAnalyzeParams,
  type AssessmentSuggestionInput,
  type AssessmentTestParams,
  type ChatClearParams,
  type ChatConfirmActionParams,
  type ChatHistoryParams,
  type ChatListActionsParams,
  type ChatNewParams,
  type ChatObserverEvidenceParams,
  type ChatSaveMemoryParams,
  type ChatScreenEvidenceParams,
  type ChatSessionContextParams,
  type ChatSessionCreateParams,
  type ChatSessionDeleteParams,
  type ChatSessionPinParams,
  type ChatSessionsBulkDeleteParams,
  type CopilotConfigureParams,
  type CopilotFormatInstructionParams,
  type CopilotMemoryAppendParams,
  type CopilotMemorySetParams,
  type CopilotSoulSetParams,
  type CopilotStartParams,
  type CopilotStopParams,
  type FailureTriageAnalyzeParams,
  type FailureTriageFeedbackParams,
  type FailureTriageGetParams,
  type FinetuneExportDPOParams,
  type FinetuneExportSFTParams,
  type FinetuneIndexParams,
  type ImprovementApplyParams,
  type ImprovementChatParams,
  type LLMAuthAddParams,
  type LLMAuthImportParams,
  type LLMAuthLoginParams,
  type LLMAuthRefreshParams,
  type LLMAuthRemoveParams,
  type LLMAuthTestParams,
  type LLMConfigSetParams,
  Methods,
} from '@farmslot/protocol';

import {
  assessmentEvaluate,
  assessmentExport,
  assessmentFeedback,
  assessmentGet,
  assessmentList,
  assessmentStatus,
  assessmentSummary,
  assessmentTest,
} from '../../methods/assessment.js';
import {
  assessmentSuggestionAnalyze,
  assessmentSuggestionPreview,
} from '../../methods/assessment-suggestion.js';
import {
  chatArchive,
  chatClear,
  chatConfirmAction,
  chatContext,
  chatListActions,
  chatNew,
  chatObserverEvidence,
  chatSaveMemory,
  chatScreenEvidence,
  chatSessionContext,
  chatSessionCreate,
  chatSessionDelete,
  chatSessionPin,
  chatSessions,
  chatSessionsBulkDelete,
} from '../../methods/chat.js';
import { copilotFormatInstruction } from '../../methods/copilot.js';
import {
  copilotConfigure,
  copilotMemoryAppend,
  copilotMemoryGet,
  copilotMemorySet,
  copilotSoulGet,
  copilotSoulSet,
  copilotStart,
  copilotStatus,
  copilotStop,
} from '../../methods/copilot-runtime.js';
import {
  failureTriageAnalyze,
  failureTriageFeedback,
  failureTriageGet,
} from '../../methods/failure-triage.js';
import { finetuneExportDPO, finetuneExportSFT, finetuneIndex } from '../../methods/finetune.js';
import { improvementApply, improvementChat } from '../../methods/improvement.js';
import {
  llmAuthAdd,
  llmAuthImport,
  llmAuthList,
  llmAuthLogin,
  llmAuthRefresh,
  llmAuthRemove,
  llmAuthTest,
} from '../../methods/llm-auth.js';
import { llmConfigGet, llmConfigSet, llmTiers } from '../../methods/llm-config.js';

import type { DomainRouteTable } from './types.js';

export const aiCopilotRoutes: DomainRouteTable = {
  // Fine-tuning data export
  [Methods.FINETUNE_INDEX]: (p) => finetuneIndex(p as FinetuneIndexParams),
  [Methods.FINETUNE_EXPORT_SFT]: (p) => finetuneExportSFT(p as FinetuneExportSFTParams),
  [Methods.FINETUNE_EXPORT_DPO]: (p) => finetuneExportDPO(p as FinetuneExportDPOParams),

  // LLM Auth & Config
  [Methods.LLM_AUTH_LIST]: () => llmAuthList(),
  [Methods.LLM_AUTH_ADD]: (p) => llmAuthAdd(p as LLMAuthAddParams),
  [Methods.LLM_AUTH_REMOVE]: (p) => llmAuthRemove(p as LLMAuthRemoveParams),
  [Methods.LLM_AUTH_TEST]: (p) => llmAuthTest(p as LLMAuthTestParams),
  [Methods.LLM_AUTH_IMPORT]: (p) => llmAuthImport(p as LLMAuthImportParams),
  [Methods.LLM_AUTH_REFRESH]: (p) => llmAuthRefresh(p as LLMAuthRefreshParams),
  [Methods.LLM_AUTH_LOGIN]: (p, { emit }) => llmAuthLogin(p as LLMAuthLoginParams, emit),
  [Methods.LLM_CONFIG_GET]: () => llmConfigGet(),
  [Methods.LLM_CONFIG_SET]: (p) => llmConfigSet(p as LLMConfigSetParams),
  [Methods.LLM_TIERS]: () => llmTiers(),

  // Structured assessment & failure triage
  [Methods.ASSESSMENT_EVALUATE]: (p) => assessmentEvaluate(p as AssessmentEvaluationParams),
  [Methods.ASSESSMENT_GET]: (p) => assessmentGet(p as AssessmentRecordParams),
  [Methods.ASSESSMENT_REPORT]: (p) => assessmentExport(p as AssessmentReportParams),
  [Methods.ASSESSMENT_LIST]: (p) => assessmentList(p as AssessmentHistoryParams),
  [Methods.ASSESSMENT_FEEDBACK]: (p) => assessmentFeedback(p as AssessmentFeedbackParams),
  [Methods.ASSESSMENT_SUMMARY]: () => assessmentSummary(),
  [Methods.FAILURE_TRIAGE_GET]: (p) => failureTriageGet(p as FailureTriageGetParams),
  [Methods.FAILURE_TRIAGE_ANALYZE]: (p) => failureTriageAnalyze(p as FailureTriageAnalyzeParams),
  [Methods.FAILURE_TRIAGE_FEEDBACK]: (p) => failureTriageFeedback(p as FailureTriageFeedbackParams),
  [Methods.ASSESSMENT_STATUS]: () => assessmentStatus(),
  [Methods.ASSESSMENT_TEST]: (p) => assessmentTest(p as AssessmentTestParams),
  [Methods.ASSESSMENT_SUGGESTION_PREVIEW]: (p) =>
    assessmentSuggestionPreview(p as AssessmentSuggestionInput),
  [Methods.ASSESSMENT_SUGGESTION_ANALYZE]: (p) =>
    assessmentSuggestionAnalyze(p as AssessmentSuggestionAnalyzeParams),

  // Co-Pilot Chat
  [Methods.CHAT_ARCHIVE]: (p) => chatArchive(p as ChatHistoryParams),
  [Methods.CHAT_CLEAR]: (p) => chatClear(p as ChatClearParams),
  [Methods.CHAT_NEW]: (p, { emit }) => chatNew(p as ChatNewParams, emit),
  [Methods.CHAT_SESSIONS]: () => chatSessions(),
  [Methods.CHAT_SESSION_CREATE]: (p) => chatSessionCreate(p as ChatSessionCreateParams),
  [Methods.CHAT_SESSION_DELETE]: (p) => chatSessionDelete(p as ChatSessionDeleteParams),
  [Methods.CHAT_SESSIONS_BULK_DELETE]: (p) =>
    chatSessionsBulkDelete(p as ChatSessionsBulkDeleteParams),
  [Methods.CHAT_SESSION_PIN]: (p) => chatSessionPin(p as ChatSessionPinParams),
  [Methods.CHAT_SCREEN_EVIDENCE]: (p) => chatScreenEvidence(p as ChatScreenEvidenceParams),
  [Methods.CHAT_OBSERVER_EVIDENCE]: (p) => chatObserverEvidence(p as ChatObserverEvidenceParams),
  [Methods.CHAT_SAVE_MEMORY]: (p, { emit }) => chatSaveMemory(p as ChatSaveMemoryParams, emit),
  [Methods.CHAT_CONFIRM_ACTION]: (p, { emit }) =>
    chatConfirmAction(p as ChatConfirmActionParams, emit),
  [Methods.CHAT_LIST_ACTIONS]: (p) => chatListActions(p as ChatListActionsParams),
  [Methods.CHAT_CONTEXT]: () => chatContext(),
  [Methods.CHAT_SESSION_CONTEXT]: (p) => chatSessionContext(p as ChatSessionContextParams),

  // Co-Pilot Runtime & Improvement
  [Methods.COPILOT_STATUS]: () => copilotStatus(),
  [Methods.COPILOT_CONFIGURE]: (p, { authorizeInteractiveCommand }) =>
    copilotConfigure(p as CopilotConfigureParams, authorizeInteractiveCommand),
  [Methods.COPILOT_START]: (p, { authorizeInteractiveCommand }) =>
    copilotStart(p as CopilotStartParams, authorizeInteractiveCommand),
  [Methods.COPILOT_STOP]: (p, { authorizeInteractiveCommand }) =>
    copilotStop(p as CopilotStopParams, authorizeInteractiveCommand),
  [Methods.COPILOT_SOUL_GET]: () => copilotSoulGet(),
  [Methods.COPILOT_SOUL_SET]: (p, { authorizeInteractiveCommand }) =>
    copilotSoulSet(p as CopilotSoulSetParams, authorizeInteractiveCommand),
  [Methods.COPILOT_MEMORY_GET]: () => copilotMemoryGet(),
  [Methods.COPILOT_MEMORY_SET]: (p, { authorizeInteractiveCommand }) =>
    copilotMemorySet(p as CopilotMemorySetParams, authorizeInteractiveCommand),
  [Methods.COPILOT_MEMORY_APPEND]: (p, { authorizeInteractiveCommand }) =>
    copilotMemoryAppend(p as CopilotMemoryAppendParams, authorizeInteractiveCommand),
  [Methods.COPILOT_FORMAT_INSTRUCTION]: (p) =>
    copilotFormatInstruction(p as CopilotFormatInstructionParams),
  [Methods.IMPROVEMENT_CHAT]: (p, { emit }) => improvementChat(p as ImprovementChatParams, emit),
  [Methods.IMPROVEMENT_APPLY]: (p, { emit }) => improvementApply(p as ImprovementApplyParams, emit),
};
