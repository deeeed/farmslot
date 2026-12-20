// What `recipe bundle` runs. Loaded on use: no other command pays for the evidence modules.
import { readFile } from 'node:fs/promises';
import path from 'node:path';

import type { Command } from 'commander';

import {
  createEvidencePublisher,
  directoryStore,
  publishEvidence,
} from '@farmslot/evidence-viewer';
import {
  assertEvidenceTierAllowed,
  type EvidencePublishPolicy,
  isRecord,
  type ProjectEvidenceConfig,
  resolveEvidencePublishPolicy,
  validateProjectEvidenceConfig,
} from '@farmslot/protocol';
import { resolveRecipeCliPath } from '@farmslot/recipe-runner/cli/support';

import { resolveContext } from '../context.js';
import { dropEvidencePublisher } from '../evidence-drop-publisher.js';
import { evidenceScrubber } from '../traces/evidence-scrubber.js';

import { projectRecipeHostOptions } from './recipe-project.js';

/** One variable per credential name, so a project can only be sent the secret it names. */
const credentialEnv = (name: string) =>
  `FARMSLOT_EVIDENCE_TOKEN_${name.toUpperCase().replace(/[^A-Z0-9]/gu, '_')}`;

/** Beside the evidence, ready for `gh pr create --body-file`. */
const PR_MARKDOWN_FILE = 'pr-proof.md';

export interface BundleOptions {
  ask?: string;
  askFile?: string;
  source?: string;
  repo?: string;
  base?: string;
  head?: string;
  pr?: string;
  mode?: 'stills' | 'clips';
  out?: string;
  publish?: boolean;
  project?: string;
  repoVisibility: 'public' | 'private' | 'unknown';
}

function usage(message: string): Error {
  return Object.assign(new Error(message), { code: 'INVALID_EVIDENCE_BUNDLE' });
}

async function initialAsk(options: BundleOptions): Promise<string> {
  if ((options.ask === undefined) === (options.askFile === undefined))
    throw usage('Pass the task as --ask <text> or --ask-file <path>.');
  return (options.ask ?? (await readFile(resolveRecipeCliPath(options.askFile!), 'utf8'))).trim();
}

/** The selected project's publication policy; a checkout outside every project gets the default. */
async function projectPolicy(
  options: BundleOptions,
): Promise<{ policy: EvidencePublishPolicy; root: string }> {
  const shared = await import('@farmslot/recipe-cli/harness');
  const project = await shared.resolveProjectViewer(
    await projectRecipeHostOptions(
      'view',
      undefined,
      options.project ? { project: options.project } : {},
    ),
  );
  let config: ProjectEvidenceConfig | undefined;
  if (project) {
    const document: unknown = JSON.parse(
      await readFile(path.join(project.root, 'project.json'), 'utf8'),
    );
    if (isRecord(document) && document.evidence !== undefined) {
      const evidence = document.evidence;
      validateProjectEvidenceConfig(evidence);
      config = evidence;
    }
  }
  return {
    policy: resolveEvidencePublishPolicy(config, { mode: options.mode }),
    root: project?.root ?? process.cwd(),
  };
}

export async function bundleRun(runDir: string, options: BundleOptions, cmd: Command) {
  if (Boolean(options.out) === Boolean(options.publish))
    throw usage('Pass --out <dir> to write the page, or --publish to send it.');
  const project = await projectPolicy(options);
  // A folder takes the project's media policy too: `off` says the run shows what must not leave.
  const policy: EvidencePublishPolicy = options.out
    ? {
        ...project.policy,
        tier: 'org',
        sink: { kind: 'local-drop', dir: resolveRecipeCliPath(options.out) },
      }
    : project.policy;
  const { mode, tier } = policy;
  if (mode === 'off') return { published: false as const };
  // Checked again at the publish; here, like the sink, a refusal should cost no encoding.
  assertEvidenceTierAllowed(policy, options.repoVisibility);
  const shared = await import('@farmslot/recipe-cli/harness');
  const runFolder = resolveRecipeCliPath(runDir);
  const revision = shared.runEvidenceRevision(runFolder, options);
  const publisher = await createEvidencePublisher(policy, {
    resolveDir: (dir) => path.resolve(project.root, dir),
    drops: () =>
      dropEvidencePublisher(resolveContext(cmd), { repo: revision.name, pr: options.pr }),
    credential: (name) => {
      const variable = credentialEnv(name);
      const secret = process.env[variable]?.trim();
      if (!secret) throw usage(`Set ${variable} to the secret of the credential ${name}.`);
      return secret;
    },
  });
  const { RECIPE_CLI_VERSION } = await import('@farmslot/recipe-cli');
  const { bundle, blobs, runPassed } = await shared.bundleRunEvidence(runFolder, {
    task: {
      initialAsk: await initialAsk(options),
      ...(options.source
        ? {
            source: {
              kind: /^https?:/u.test(options.source) ? ('issue' as const) : ('note' as const),
              ref: options.source,
            },
          }
        : {}),
    },
    repo: {
      ...revision,
      ...(options.pr === undefined ? {} : { prNumber: Number(options.pr) }),
    },
    policy: { mode, tier },
    producer: `@farmslot/recipe-cli ${RECIPE_CLI_VERSION}`,
    scrubber: await evidenceScrubber(),
    gifPreview: policy.gifPreview,
  });
  const publication = await publishEvidence(bundle, blobs, publisher, {
    repoVisibility: options.repoVisibility,
    allowPublicFromPrivate: policy.allowPublicFromPrivate,
  });
  let prMarkdown: string | undefined;
  if (options.out) {
    const out = resolveRecipeCliPath(options.out);
    await directoryStore(out).put(
      PR_MARKDOWN_FILE,
      Buffer.from(shared.renderEvidencePrMarkdown(bundle, runPassed)),
      'text/markdown',
    );
    prMarkdown = path.join(out, PR_MARKDOWN_FILE);
  }
  return {
    published: true as const,
    mode,
    tier,
    ...publication,
    ...(prMarkdown ? { prMarkdown } : {}),
  };
}
