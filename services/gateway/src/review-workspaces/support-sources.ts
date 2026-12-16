import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, readlinkSync } from 'node:fs';
import path from 'node:path';

import type { ReviewWorkspaceSupportConfig } from '@farmslot/protocol';
import { currentFarmPaths } from '@farmslot/protocol/node/farm-paths';
import { readPoolFiles } from '@farmslot/protocol/node/slot-by-repo';
import {
  currentProjectSources,
  type RawPoolJson,
  resolveSourceBinding,
  validateMachineEnv,
} from '@farmslot/slot-config';

import { isLocal } from '../core/locality.js';
import { resolveConfiguredExecutionTemplateSources } from '../host-services/execution-template-sources.js';

import { reviewSkillInstallerDirectory } from './skills.js';

export const readGatewayPools = (): RawPoolJson[] =>
  readPoolFiles<RawPoolJson>(currentFarmPaths('gateway').pool).map(({ pool }) => pool);

/**
 * Support sources resolve on the gateway host, so only gateway-host pools
 * contribute `pool.env`. A key those pools disagree on is left out, and an
 * explicit process env value always wins.
 */
export interface SupportEnvSource {
  readPools: () => RawPoolJson[];
  env: () => NodeJS.ProcessEnv;
}

export function supportEnv(deps: SupportEnvSource): NodeJS.ProcessEnv {
  const poolEnv: Record<string, string> = {};
  const conflicts = new Set<string>();
  for (const pool of deps.readPools()) {
    if (!isLocal(pool.host, pool.machine)) continue;
    for (const [name, value] of Object.entries(validateMachineEnv(pool.env, pool.machine))) {
      if (Object.hasOwn(poolEnv, name) && poolEnv[name] !== value) conflicts.add(name);
      else poolEnv[name] = value;
    }
  }
  for (const name of conflicts) delete poolEnv[name];
  return { ...poolEnv, ...deps.env() };
}

/** Metadata includes ctime/inode as well as content size/mtime, including dirty source trees. */
export async function sourceFingerprint(
  projectConfig: string,
  config: ReviewWorkspaceSupportConfig,
  envSource: SupportEnvSource,
): Promise<string> {
  const definitions = [
    ...(config.skills ?? []),
    ...(config.libraries ?? []),
    ...(config.runtime ? [config.runtime] : []),
  ];
  const resolution = await resolveConfiguredExecutionTemplateSources(
    {
      sources: definitions.map((source, i) => ({
        id: String(i),
        kind: 'workspace',
        root: source.root,
        ...(source.subpath ? { subpath: source.subpath } : {}),
      })),
    },
    {
      resolveSourceBinding: currentProjectSources()
        ? (selection) => resolveSourceBinding(selection, currentProjectSources()!.materialization)
        : undefined,
      projectPackRoot: path.dirname(projectConfig),
      env: supportEnv(envSource),
    },
  );
  if (resolution.unavailable.length)
    throw new Error(
      `Admitted review support source is unavailable: ${resolution.unavailable.map((item) => `${definitions[Number(item.id)].name} (${item.reason})`).join(', ')}`,
    );
  const fingerprint = createHash('sha256').update(JSON.stringify(config));
  for (const [index, source] of resolution.sources.entries()) {
    fingerprint.update(JSON.stringify([source.root, source.sourceRevision, source.sourceDirty]));
    const definition = definitions[index];
    const includeDependencies = definition === config.runtime;
    function visit(directory: string) {
      for (const name of readdirSync(directory).sort()) {
        if (name === '.git' || (!includeDependencies && name === 'node_modules')) continue;
        const file = path.join(directory, name),
          st = lstatSync(file, { bigint: true });
        fingerprint.update(
          JSON.stringify([
            file,
            String(st.ino),
            String(st.mode),
            String(st.size),
            String(st.mtimeNs),
            String(st.ctimeNs),
          ]),
        );
        if (st.isSymbolicLink()) fingerprint.update(readlinkSync(file));
        else if (st.isDirectory()) visit(file);
      }
    }
    visit(source.root);
    if ('install' in definition && definition.install && definition.subpath)
      visit(reviewSkillInstallerDirectory(source.root, definition.subpath));
  }
  return fingerprint.digest('hex');
}
