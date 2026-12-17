// onboarding/pack-template-ambiguities.ts: replays a pack's implicit execution-template
// selection, as the gateway resolves it, for the pack-parity doctor check.
import { existsSync } from 'node:fs';
import { hostname as osHostname } from 'node:os';
import { join } from 'node:path';

import {
  ExecutionTemplateSelectionError,
  listCompatibleExecutionTemplates,
  listExecutionTemplates,
  projectWorkerTemplateSource,
  resolveConfiguredExecutionTemplateSources,
  type ResolveConfiguredExecutionTemplateSourcesOptions,
  selectExecutionTemplate,
  type UnavailableExecutionTemplateSource,
} from '@farmslot/agent-runtime';
import {
  EXECUTION_TEMPLATE_DOMAIN_LABEL_PREFIX,
  type ExecutionTemplateRunMode,
  type ProjectExecutionTemplatesConfig,
} from '@farmslot/protocol';
import { readPoolFiles } from '@farmslot/protocol/node/slot-by-repo';
import { localPoolEnv, type RawPoolJson } from '@farmslot/slot-config';

/** A dispatch the pack's execution-template catalog cannot resolve without an exact id. */
export interface PackTemplateAmbiguity {
  flow: string;
  runMode: ExecutionTemplateRunMode;
  /** Absent when the ambiguity holds on every platform. */
  platform?: string;
  templateIds: string[];
}

export type UnavailableTemplateSource = UnavailableExecutionTemplateSource & { error?: string };

/**
 * The env configured source roots resolve from on the gateway host: this host's `pool.env`
 * (clean installs write roots there) under the process env, which wins. Pools count as this
 * host's by the gateway's own locality rule, so doctor and dispatch agree on SSH aliases.
 * Throws when a local pool's `env` is malformed.
 */
export function gatewayTemplateSourceEnv(
  poolDir: string,
  hostname = osHostname(),
): NodeJS.ProcessEnv {
  const pools = existsSync(poolDir)
    ? readPoolFiles<RawPoolJson>(poolDir).map(({ pool }) => pool)
    : [];
  return { ...localPoolEnv(pools, hostname), ...process.env };
}

/** The modes a dispatch resolves a template for without naming one. */
const IMPLICIT_RUN_MODES: readonly ExecutionTemplateRunMode[] = ['autonomous', 'interactive'];
/** Stands for a platform no template names: only `*` templates are compatible with it. */
const ANY_OTHER_PLATFORM = '*';

/**
 * The platforms a pack declares in `platforms`; undefined when it declares none. A shared source
 * may name platforms the pack never dispatches on (android templates in a desktop pack).
 */
function declaredPlatforms(projectJson: Record<string, unknown>): Set<string> | undefined {
  const platforms = projectJson.platforms;
  if (!platforms || typeof platforms !== 'object' || Array.isArray(platforms)) return undefined;
  const names = Object.keys(platforms);
  return names.length > 0 ? new Set(names) : undefined;
}

/** Resolves a configured source bound to a source entry, from a verified materialization. */
export type PackSourceBindingResolver =
  ResolveConfiguredExecutionTemplateSourcesOptions['resolveSourceBinding'];

/**
 * Replay the gateway's implicit selection for every flow and run mode of a pack that uses an
 * execution-template catalog, over the same sources (the pack's worker templates plus its
 * configured sources, source-bound ones through `resolveSourceBinding`). Template-folder packs
 * pick the flow's default file and cannot be ambiguous.
 */
export function templateAmbiguities(
  projectDir: string,
  project: string,
  projectJson: Record<string, unknown>,
  resolveSourceBinding: PackSourceBindingResolver,
  env: NodeJS.ProcessEnv | undefined,
): {
  templateAmbiguities: PackTemplateAmbiguity[];
  unavailableTemplateSources: UnavailableTemplateSource[];
} {
  const config = projectJson.execution_templates as ProjectExecutionTemplatesConfig | undefined;
  if (config === undefined) return { templateAmbiguities: [], unavailableTemplateSources: [] };
  // One source at a time: a binding that throws (say, a removed verified entry) costs only
  // that source, which is reported, and the rest of the catalog is still evaluated.
  const configured: UnavailableTemplateSource[] = [];
  const sources = [projectWorkerTemplateSource(project, join(projectDir, 'templates'))];
  for (const source of config.sources ?? []) {
    try {
      const resolved = resolveConfiguredExecutionTemplateSources(
        { sources: [source] },
        {
          projectPackRoot: projectDir,
          ...(env ? { env } : {}),
          ...(resolveSourceBinding ? { resolveSourceBinding } : {}),
        },
      );
      sources.push(...resolved.sources);
      configured.push(...resolved.unavailable);
    } catch (error) {
      configured.push({
        id: source.id,
        reason: 'invalid-root',
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  const entries = listExecutionTemplates({ sources, includeShadowed: false });
  const declared = declaredPlatforms(projectJson);
  const ambiguities: PackTemplateAmbiguity[] = [];
  for (const flow of [...new Set(entries.map((entry) => entry.flow))].sort()) {
    const named = entries
      .filter((entry) => entry.flow === flow)
      .flatMap((entry) => entry.platforms)
      .filter(
        (platform) => platform !== ANY_OTHER_PLATFORM && (!declared || declared.has(platform)),
      );
    for (const platform of [ANY_OTHER_PLATFORM, ...[...new Set(named)].sort()]) {
      for (const runMode of IMPLICIT_RUN_MODES) {
        try {
          selectExecutionTemplate({ sources, flow, platform, runMode, defaults: config.defaults });
        } catch (error) {
          // Only ambiguity is this check's finding; other refusals have their own diagnostics.
          if (!(error instanceof ExecutionTemplateSelectionError)) throw error;
          if (error.code !== 'ambiguous') continue;
          const templateIds = listCompatibleExecutionTemplates({ sources, flow, platform })
            .filter(
              (entry) =>
                !entry.labels.some((label) =>
                  label.startsWith(EXECUTION_TEMPLATE_DOMAIN_LABEL_PREFIX),
                ),
            )
            .map((entry) => entry.id)
            .sort();
          ambiguities.push({
            flow,
            runMode,
            ...(platform !== ANY_OTHER_PLATFORM ? { platform } : {}),
            templateIds,
          });
        }
      }
    }
  }
  return { templateAmbiguities: ambiguities, unavailableTemplateSources: configured };
}
