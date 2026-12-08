import type { ProjectConfig } from '@farmslot/protocol';

export function normalizeProjectWebhooks(raw: unknown): ProjectConfig['webhooks'] {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const webhooks = raw as Record<string, unknown>;
  return {
    github_secret: typeof webhooks.github_secret === 'string' ? webhooks.github_secret : undefined,
    jira_secret: typeof webhooks.jira_secret === 'string' ? webhooks.jira_secret : undefined,
    github_principal_id:
      typeof webhooks.github_principal_id === 'string' ? webhooks.github_principal_id : undefined,
    jira_principal_id:
      typeof webhooks.jira_principal_id === 'string' ? webhooks.jira_principal_id : undefined,
    auto_dispatch: typeof webhooks.auto_dispatch === 'boolean' ? webhooks.auto_dispatch : undefined,
    allow_fork_prs:
      typeof webhooks.allow_fork_prs === 'boolean' ? webhooks.allow_fork_prs : undefined,
  };
}
