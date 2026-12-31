// Options every project-bound recipe command shares.
import { type Command, Option } from 'commander';

export function collectRecipeOption(value: string, previous: string[]): string[] {
  return [...previous, value];
}

export function recipeProjectOptions(command: Command): Command {
  return command
    .option('--project <name>', 'Select a registered project')
    .option('--projects-dir <path>', 'Operator-owned project registry')
    .option(
      '--authorize-provider <module>',
      'Authorize an exact discovered provider source',
      collectRecipeOption,
      [],
    )
    .option('--adapter <name>', 'Select the project runtime')
    .option('--app <name>', 'Select a monorepo app')
    .option('--slot <id>', 'Select one pool slot')
    .option('--device <id>', 'Select one device')
    .option('--platform <name>', 'Select a provider platform')
    .option('--watcher-port <port>', 'Select the app transport port')
    .option('--cdp-port <port>', 'Select the CDP transport port')
    .option('--runtime-dir <path>', 'Target-relative recipe runtime directory')
    .option('--library <name=path>', 'Override a recipe library', collectRecipeOption, []);
}

export function recipeRecordingOptions(command: Command): Command {
  return command
    .addOption(new Option('--record-video [mode]', 'Record evidence').choices(['full-run', 'off']))
    .option('--recording-reason <text>', 'Explain an explicit recording opt-out');
}

export function executionArtifactsHelp(operation: 'run' | 'call'): string {
  return operation === 'run'
    ? 'Artifact directory for this execution'
    : 'Artifact directory; omit for exploratory calls';
}
