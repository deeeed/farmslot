#!/usr/bin/env node
import { runPiExtensionCli } from '../dist/cli.js';

const exitCode = runPiExtensionCli(process.argv.slice(2));
process.exit(exitCode);
