import type {
  ProjectIntegrationLevelKey,
  ProjectIntegrationMaturity,
} from '../contracts/project-integration.js';

import { Methods } from './registry.js';

export const ProjectMethods = {
  integrationStatus: Methods.PROJECT_INTEGRATION_STATUS,
} as const;

/** Parameters for `project.integrationStatus`. */
export interface ProjectIntegrationMaturityParams {
  /** Optional single-project selector; omit to inspect all registered farm packs. */
  project?: string;
}

/** Result for `project.integrationStatus`. */
export interface ProjectIntegrationMaturityResult {
  /** ISO-8601 timestamp when the gateway evaluated the maturity snapshot. */
  generatedAt: string;
  /** Per-project maturity reports sorted by project name. */
  projects: ProjectIntegrationMaturity[];
  /** Aggregate counts across all inspected projects. */
  summary: {
    totalProjects: number;
    byLevel: Record<ProjectIntegrationLevelKey, number>;
  };
}
