import type {
  ExecutionTemplateOptions,
  ExecutionTemplateRunMode,
  FlowType,
  PoolConfig,
  ProjectAutoRecoveryConfig,
  ProjectBacklogConfig,
  ProjectConfig,
  PRSourceAccount,
  SlotConfigUpdate,
  TemplatePreview,
  WorkerTemplateOption,
} from '../contracts/index.js';

import { Methods } from './registry.js';
import type { UpstreamObservation } from './resource-observers.js';

export const ConfigMethods = {
  pools: Methods.CONFIG_POOLS,
  pool: Methods.CONFIG_POOL,
  projects: Methods.CONFIG_PROJECTS,
  githubAccounts: Methods.CONFIG_GITHUB_ACCOUNTS,
  project: Methods.CONFIG_PROJECT,
  poolRaw: Methods.CONFIG_POOL_RAW,
  templates: Methods.CONFIG_TEMPLATES,
  templatePreview: Methods.CONFIG_TEMPLATE_PREVIEW,
  templateOptions: Methods.CONFIG_TEMPLATE_OPTIONS,
  slotUpdate: Methods.CONFIG_SLOT_UPDATE,
  poolUpdate: Methods.CONFIG_POOL_UPDATE,
  externalFilesGet: Methods.CONFIG_EXTERNAL_FILES_GET,
  externalFilesSet: Methods.CONFIG_EXTERNAL_FILES_SET,
  sessionTransportGet: Methods.CONFIG_SESSION_TRANSPORT_GET,
  sessionTransportSet: Methods.CONFIG_SESSION_TRANSPORT_SET,
  projectAutoRecoveryUpdate: Methods.CONFIG_PROJECT_AUTO_RECOVERY_UPDATE,
  projectBacklogUpdate: Methods.CONFIG_PROJECT_BACKLOG_UPDATE,
} as const;

export interface ExternalFileSettings {
  externalFileAllowlistRoots: string[];
}

export interface ConfigPoolParams {
  machine: string;
}

export interface ConfigPoolResult {
  pool: PoolConfig;
}

export interface ConfigPoolRawResult {
  raw: string;
}

export interface ConfigProjectParams {
  project: string;
}

export interface ProjectLearningsDocument {
  exists: boolean;
  relativePath: string;
  content: string;
  updatedAt: string | null;
  sizeBytes: number | null;
}

export interface ConfigProjectResult {
  project: ProjectConfig;
  learnings: ProjectLearningsDocument;
}

export interface ConfigTemplatesParams {
  project: string;
}

export interface ConfigTemplatesResult {
  templates: TemplatePreview[];
}

export interface ConfigTemplatePreviewParams {
  project: string;
  flowType: string;
  executionTemplateId?: string;
  executionTemplateSourceId?: string;
  executionTemplateSha256?: string;
}

export interface ConfigTemplatePreviewResult {
  template: TemplatePreview;
}

export interface ConfigTemplateOptionsParams {
  project: string;
  /** Required unless `unfiltered` is true. */
  flowType?: FlowType;
  platform?: string;
  /** Run mode of the run being prepared; matches project default rules only. */
  runMode?: ExecutionTemplateRunMode;
  domain?: string;
  executionTemplateId?: string;
  /**
   * Return the full project catalog (every domain, including
   * domain-restricted and shadowed sources). Clients filter locally.
   * `flowType` may be omitted. When set, worker-template options and the
   * execution-template catalog are both limited to that flow.
   */
  unfiltered?: boolean;
}

export interface ConfigTemplateOptionsResult {
  options: WorkerTemplateOption[];
  /** Present only when the project opts into the shared configured catalog. */
  executionTemplates?: ExecutionTemplateOptions;
}

export interface ConfigSlotUpdateParams {
  slotId: string;
  update: SlotConfigUpdate;
}

export interface ConfigSlotUpdateResult {
  ok: boolean;
}

export interface ConfigPoolUpdateParams {
  machine: string;
  content: string;
  /** The text the edit started from. A file that changed since is refused, not overwritten. */
  expectedContent?: string;
}

export interface ConfigPoolUpdateResult {
  ok: boolean;
  backup: string;
}

export interface ConfigProjectAutoRecoveryUpdateParams {
  project: string;
  autoRecovery: ProjectAutoRecoveryConfig;
}

export interface ConfigProjectAutoRecoveryUpdateResult {
  ok: boolean;
  backup: string;
  project: ProjectConfig;
}

export interface ConfigProjectBacklogUpdateParams {
  project: string;
  backlog: ProjectBacklogConfig;
}

export interface ConfigProjectBacklogUpdateResult {
  ok: boolean;
  backup: string;
  project: ProjectConfig;
}
export interface ConfigPoolsResult {
  pools: PoolConfig[];
}

export interface ConfigProjectsResult {
  projects: ProjectConfig[];
}

/** Authenticated GitHub identities available to the gateway. No credentials leave the server. */
export interface ConfigGitHubAccountsResult {
  accounts: Array<PRSourceAccount & { active: boolean }>;
  checkedAt: string;
  error?: string;
  observation?: UpstreamObservation;
}
export interface ConfigGitHubAccountsParams {
  refresh?: boolean;
}
