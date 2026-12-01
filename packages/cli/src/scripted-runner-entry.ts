import { Command } from 'commander';

import { registerScriptedRunnerCommand } from './commands/scripted-runner.js';
import { installStdoutEpipeHandler } from './output.js';

installStdoutEpipeHandler();

const program = new Command();

program.name('farmslot').description('Farmslot scripted runner harness').version('0.1.0');

registerScriptedRunnerCommand(program);

await program.parseAsync();
