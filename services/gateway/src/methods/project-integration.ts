import type {
  ProjectIntegrationMaturityParams,
  ProjectIntegrationMaturityResult,
} from '@farmslot/protocol';

import { inspectProjectsIntegrationMaturity } from '../fleet/project-integration-maturity.js';

export async function projectIntegrationStatus(
  params: ProjectIntegrationMaturityParams = {},
): Promise<ProjectIntegrationMaturityResult> {
  return inspectProjectsIntegrationMaturity({
    ...(params.project !== undefined ? { project: params.project } : {}),
  });
}
