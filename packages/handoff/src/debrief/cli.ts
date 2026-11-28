import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

import {
  collectTaskDebrief,
  completeTaskDebrief,
  debriefPath,
  isValidDebriefPromptRelativePath,
  readTaskDebrief,
  renderTaskDebrief,
  resolveDebriefScrubOptions,
  resolveProjectDebriefPromptOverride,
  type TaskDebriefOptions,
  type TaskDebriefPromptOverride,
  writeTaskDebrief,
} from './index.js';

export const TASK_DEBRIEF_CLI_USAGE =
  'handoff debrief prepare|finalize|validate|show <task-dir> [--prompt-file <file>] [--project-dir <dir>] [--bound | --export <file>]';

async function readResponse(): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    size += bytes.length;
    if (size > 128 * 1024) throw new Error('Debrief response exceeds 128 KiB.');
    chunks.push(bytes);
  }
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
}

function printJson(value: unknown): void {
  process.stdout.write(JSON.stringify(value, null, 2) + '\n');
}

interface ParsedDebriefCliArgs {
  command: 'prepare' | 'finalize' | 'validate' | 'show';
  directory: string;
  bound: boolean;
  exportFile?: string;
  promptFile?: string;
  projectDir?: string;
}

function parseDebriefCliArgs(argv: readonly string[]): ParsedDebriefCliArgs {
  const [command, directory, ...rest] = argv;
  if (
    !directory ||
    directory.startsWith('-') ||
    (command !== 'prepare' &&
      command !== 'finalize' &&
      command !== 'validate' &&
      command !== 'show')
  )
    throw new Error(TASK_DEBRIEF_CLI_USAGE);

  let bound = false;
  let exportFile: string | undefined;
  let promptFile: string | undefined;
  let projectDir: string | undefined;

  for (let i = 0; i < rest.length; i += 1) {
    const flag = rest[i];
    if (flag === '--bound') {
      if (command !== 'validate' || bound) throw new Error(TASK_DEBRIEF_CLI_USAGE);
      bound = true;
    } else if (flag === '--export') {
      const value = rest[i + 1];
      if (command !== 'show' || !value || exportFile !== undefined)
        throw new Error(TASK_DEBRIEF_CLI_USAGE);
      exportFile = value;
      i += 1;
    } else if (flag === '--prompt-file') {
      const value = rest[i + 1];
      if (command === 'show' || !value || promptFile !== undefined)
        throw new Error(TASK_DEBRIEF_CLI_USAGE);
      promptFile = value;
      i += 1;
    } else if (flag === '--project-dir') {
      const value = rest[i + 1];
      if (command === 'show' || !value || projectDir !== undefined)
        throw new Error(TASK_DEBRIEF_CLI_USAGE);
      projectDir = value;
      i += 1;
    } else {
      throw new Error(TASK_DEBRIEF_CLI_USAGE);
    }
  }
  return { command, directory, bound, exportFile, promptFile, projectDir };
}

function readProjectDebriefPromptFile(projectDir: string): string | undefined {
  const configPath = path.join(projectDir, 'project.json');
  if (!existsSync(configPath)) return undefined;
  const parsed: unknown = JSON.parse(readFileSync(configPath, 'utf8'));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${configPath}: project config must be a JSON object.`);
  }
  const debrief = (parsed as { debrief?: unknown }).debrief;
  if (debrief === undefined) return undefined;
  if (!debrief || typeof debrief !== 'object' || Array.isArray(debrief)) {
    throw new Error(`${configPath}: debrief must be an object.`);
  }
  const promptFile = (debrief as { prompt_file?: unknown }).prompt_file;
  if (promptFile === undefined) return undefined;
  if (!isValidDebriefPromptRelativePath(promptFile)) {
    throw new Error(
      `${configPath}: debrief.prompt_file must be a project-relative .md path without traversal.`,
    );
  }
  return promptFile;
}

function resolveCliPromptOverride(
  args: Pick<ParsedDebriefCliArgs, 'promptFile' | 'projectDir'>,
): TaskDebriefPromptOverride | undefined {
  if (args.projectDir !== undefined) {
    const projectDir = path.resolve(args.projectDir);
    if (args.promptFile !== undefined) {
      return {
        filePath: args.promptFile,
        rootDir: projectDir,
        source: 'project',
      };
    }
    const projectPromptFile = readProjectDebriefPromptFile(projectDir);
    return resolveProjectDebriefPromptOverride({
      projectDir,
      projectPromptFile,
      checkConvention: true,
    });
  }
  if (args.promptFile !== undefined) {
    return {
      filePath: args.promptFile,
      source: 'custom',
    };
  }
  return undefined;
}

export async function runTaskDebriefCli(argv: readonly string[]): Promise<void> {
  const parsed = parseDebriefCliArgs(argv);
  const { command, directory, bound, exportFile } = parsed;
  const promptOverride = resolveCliPromptOverride(parsed);
  const options: TaskDebriefOptions = {
    scrub: resolveDebriefScrubOptions(),
    ...(promptOverride ? { prompt: promptOverride } : {}),
    tokens: {
      workspace: path.resolve(directory),
      home: homedir(),
      farmslotHome: process.env.FARMSLOT_HOME,
    },
  };
  if (command === 'prepare') {
    const { requestId, fingerprint, prompt, record } = collectTaskDebrief(directory, options);
    printJson({ requestId, fingerprint, prompt, promptMeta: record.prompt });
  } else if (command === 'finalize') {
    const response = await readResponse();
    const request = collectTaskDebrief(directory, options);
    const record = completeTaskDebrief(request, response, options);
    writeTaskDebrief(directory, record);
    printJson({ path: debriefPath, debriefId: record.debriefId, outcome: record.outcome });
  } else if (command === 'validate') {
    const record = readTaskDebrief(directory, bound ? options : undefined);
    printJson({
      valid: true,
      binding: bound ? record.identity.binding : 'shape-only',
    });
  } else {
    const markdown = renderTaskDebrief(readTaskDebrief(directory));
    if (exportFile) writeFileSync(exportFile, markdown, { flag: 'wx', mode: 0o600 });
    else process.stdout.write(markdown);
  }
}
