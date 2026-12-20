// `recipe view` and `recipe bundle`: one finished run's evidence, served here or frozen for a
// reviewer who has no gateway (ADR-082).
import path from 'node:path';
import { text } from 'node:stream/consumers';

import { type Command, Option } from 'commander';

import { resolveRecipeCliPath } from '@farmslot/recipe-runner/cli/support';

import { createEmitter } from '../envelope.js';
import { OutputContext } from '../output.js';

import type { BundleOptions } from './recipe-bundle.js';
import { projectRecipeHostOptions } from './recipe-project.js';

export function registerRecipeEvidenceCommands(recipe: Command): void {
  recipe
    .command('view')
    .description("Serve a read-only local page of a recipe run's evidence, live while it runs")
    .argument('<run-dir>', 'Recipe run folder, or a folder of runs for the run history')
    .option('--port <port>', 'Port on 127.0.0.1; 0 picks a free one', '0')
    .option('--template <module>', "Page template module; default: the project's recipe.viewer")
    .option('--project <name>', 'Select a registered project for its page template')
    .action(async (runDir: string, _options: unknown, cmd: Command) => {
      const output = new OutputContext(Boolean(cmd.optsWithGlobals().json));
      const emit = createEmitter(output, cmd);
      try {
        const shared = await import('@farmslot/recipe-cli/harness');
        const options = cmd.opts();
        const port = Number(options.port);
        if (!Number.isInteger(port) || port < 0 || port > 65_535)
          throw new Error(`--port must be a port number: ${options.port}`);
        let templatePath = typeof options.template === 'string' ? options.template : undefined;
        if (!templatePath) {
          // A checkout outside any project gets the default page; a selection that fails throws.
          const project = await shared.resolveProjectViewer(
            await projectRecipeHostOptions('view', undefined, options),
          );
          if (project?.viewer?.template)
            templatePath = path.resolve(project.root, project.viewer.template);
        }
        const server = await shared.serveRunEvidence({
          dir: resolveRecipeCliPath(runDir),
          port,
          ...(templatePath ? { template: await shared.loadRunEvidenceTemplate(templatePath) } : {}),
        });
        if (output.json) output.writeJson({ url: server.url });
        else output.write(`Run evidence: ${server.url}\nRead-only; Ctrl-C stops the server.\n`);
        await new Promise<void>((resolve) => {
          process.once('SIGINT', resolve);
          process.once('SIGTERM', resolve);
        });
        await server.close();
      } catch (error) {
        emit.fail(error);
      }
    });

  recipe
    .command('bundle')
    .description("Freeze a finished recipe run's evidence as a static, read-only review page")
    .argument('<run-dir>', 'Finished recipe run folder')
    .requiredOption('--repo <owner/name>', 'Repository under review')
    .requiredOption('--base <sha>', 'Full base commit SHA')
    .requiredOption('--head <sha>', 'Full head commit SHA')
    .option('--pr <number>', 'Pull request number')
    .option('--ask <text>', 'The task as it was first asked')
    .option('--ask-file <path>', 'Read the task from a file')
    .option('--source <ref>', 'Where the task came from: an issue URL or a short note')
    .addOption(
      new Option(
        '--mode <mode>',
        'Media to include; default: the project policy, else stills',
      ).choices(['stills', 'clips']),
    )
    .option('--out <dir>', 'Write the page, bundle.json and blobs to a folder')
    .option(
      '--publish',
      "Send them to the project's evidence.publish sink; default: Farmslot Drops",
    )
    .option('--project <name>', 'Select a registered project for its evidence.publish policy')
    .addOption(
      new Option('--repo-visibility <visibility>', 'Checked before a public-tier publication')
        .choices(['public', 'private', 'unknown'])
        .default('unknown'),
    )
    .action(async (runDir: string, options: BundleOptions, cmd: Command) => {
      const output = new OutputContext(Boolean(cmd.optsWithGlobals().json));
      const emit = createEmitter(output, cmd);
      try {
        const { bundleRun } = await import('./recipe-bundle.js');
        const result = await bundleRun(runDir, options, cmd);
        if (output.json) output.writeJson(result);
        else if (!result.published)
          output.write('evidence.publish.mode is off: nothing was bundled or sent.\n');
        else
          output.write(
            `Evidence review: ${result.reviewUrl}\nBundle: ${result.bundleId} (${result.uploadedBlobs} new media files, ${result.tier} tier)\n${
              result.tier === 'public' && !result.openedAsReader
                ? 'Not opened as a reader: the page has no web address yet.\n'
                : ''
            }${
              result.publicFromPrivate
                ? 'Warning: evidence from a repository not known to be public is now public, as allowPublicFromPrivate permits.\n'
                : ''
            }\n${result.prSummary}\n`,
          );
      } catch (error) {
        emit.fail(error);
      }
    });

  recipe
    .command('sink-credential')
    .description('Store the secret an evidence.publish sink needs, read from standard input')
    .argument('<name>', "The project's evidence.publish.credential")
    .option('--remove', 'Remove the stored secret instead')
    .addHelpText(
      'after',
      `
An http sink takes a bearer token. An s3 sink takes ACCESS_KEY_ID:SECRET_ACCESS_KEY, with
:SESSION_TOKEN for temporary credentials. The secret is never an argument and never printed.`,
    )
    .action(async (name: string, options: { remove?: boolean }, cmd: Command) => {
      const output = new OutputContext(Boolean(cmd.optsWithGlobals().json));
      const emit = createEmitter(output, cmd);
      try {
        const { removeSinkCredential, writeSinkCredential } =
          await import('@farmslot/credential-store');
        if (options.remove) {
          const removed = removeSinkCredential(name);
          if (output.json) output.writeJson({ name, removed });
          else output.write(removed ? `Removed ${name}.\n` : `Nothing is stored for ${name}.\n`);
          return;
        }
        if (process.stdin.isTTY)
          throw Object.assign(
            new Error(`Pipe the secret in: farmslot recipe sink-credential ${name} < <file>`),
            { code: 'SINK_CREDENTIAL_INVALID' },
          );
        const file = writeSinkCredential(name, await text(process.stdin));
        if (output.json) output.writeJson({ name, stored: true, file });
        else output.write(`Stored ${name} in ${file}, readable by you only.\n`);
      } catch (error) {
        emit.fail(error);
      }
    });
}
