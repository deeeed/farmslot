// What `recipe bundle` runs. Loaded on use: no other command pays for the evidence modules.
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

import type { Command } from 'commander';

import { readSinkCredential } from '@farmslot/credential-store';
import {
  createEvidencePublisher,
  directoryStore,
  publishEvidence,
} from '@farmslot/evidence-viewer';
import {
  assertEvidenceTierAllowed,
  type EvidencePublishMode,
  type EvidencePublishPolicy,
  isRecord,
  type ProjectEvidenceConfig,
  renderEvidencePrSummary,
  resolveEvidencePublishPolicy,
  validateProjectEvidenceConfig,
} from '@farmslot/protocol';
import { resolveRecipeCliPath } from '@farmslot/recipe-runner/cli/support';
import { hostEvidenceScrubber } from '@farmslot/trace-scrubber/host';

import { resolveContext } from '../context.js';
import { dropEvidencePublisher } from '../evidence-drop-publisher.js';

import { projectRecipeHostOptions } from './recipe-project.js';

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
  /** The per-PR override of the project's `evidence.publish.mode`. */
  evidence?: EvidencePublishMode;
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
    policy: resolveEvidencePublishPolicy(config, { mode: options.evidence }),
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
  // A folder that still holds an earlier page would be shared with media this PR turned off.
  if (mode === 'off' && options.out) {
    const out = resolveRecipeCliPath(options.out);
    if (['bundles', 'blobs'].some((name) => existsSync(path.join(out, name))))
      throw usage(
        `--evidence off writes pr-proof.md alone, but ${options.out} still holds an earlier review page. Use an empty folder.`,
      );
  }
  // `off` keeps the verdicts and sends nothing: no media is encoded, so no sink or tier applies.
  // Otherwise checked again at the publish; here, like the sink, a refusal costs no encoding.
  if (mode !== 'off') assertEvidenceTierAllowed(policy, options.repoVisibility);
  const shared = await import('@farmslot/recipe-cli/harness');
  const runFolder = resolveRecipeCliPath(runDir);
  const revision = shared.runEvidenceRevision(runFolder, options);
  const publisher =
    mode === 'off'
      ? undefined
      : await createEvidencePublisher(policy, {
          resolveDir: (dir) => path.resolve(project.root, dir),
          drops: () =>
            dropEvidencePublisher(resolveContext(cmd), { repo: revision.name, pr: options.pr }),
          credential: (name) => readSinkCredential(name),
        });
  const { RECIPE_CLI_VERSION } = await import('@farmslot/recipe-cli');
  const { id, bundle, blobs, runPassed } = await shared.bundleRunEvidence(runFolder, {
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
    scrubber: await hostEvidenceScrubber(),
    gifPreview: policy.gifPreview,
  });
  const publication = publisher
    ? await publishEvidence(bundle, blobs, publisher, {
        repoVisibility: options.repoVisibility,
        allowPublicFromPrivate: policy.allowPublicFromPrivate,
      })
    : undefined;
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
  const prSummary = renderEvidencePrSummary(bundle, publication, runPassed);
  const written = prMarkdown ? { prMarkdown } : {};
  return publication
    ? { published: true as const, mode, tier, ...publication, prSummary, ...written }
    : { published: false as const, mode, bundleId: id, prSummary, ...written };
}
