import fs from 'node:fs';
import path from 'node:path';

import { isRecord } from './json.js';

export const COMMAND_HELPER_PATH_RULE =
  "A command node's helper path must be a static path relative to the target; tokens ending in .ts/.js/.sh (plus .mjs/.cjs/.jsx/.tsx/.py) are preflighted as files.";

const HELPER_EXTENSION_PATTERN = /\.(?:cjs|mjs|js|jsx|ts|tsx|sh|py)$/u;

/**
 * Resolve every static helper file referenced by `command` nodes so provenance
 * and preflight bind them before execution.
 */
export function commandHelperPaths(recipe: unknown, projectRoot: string): string[] {
  const helpers = new Set<string>();
  visitRecipeValues(recipe, (value) => {
    if (!isRecord(value) || value.action !== 'command') return;
    const command =
      typeof value.cmd === 'string'
        ? value.cmd
        : typeof value.command === 'string'
          ? value.command
          : null;
    if (command === null) return;
    const candidates = commandHelperTokens(command);
    for (const token of candidates) {
      if (/[$`{}]/u.test(token)) {
        throw new Error(
          `Command helper path cannot be bound before execution: ${token}. ${COMMAND_HELPER_PATH_RULE}`,
        );
      }
      if (!isHelperToken(token)) continue;
      const absolute = path.isAbsolute(token)
        ? path.resolve(token)
        : path.resolve(projectRoot, token);
      let stat: fs.Stats;
      try {
        stat = fs.lstatSync(absolute);
      } catch {
        throw new Error(
          `Command helper source does not exist: ${token}. ${COMMAND_HELPER_PATH_RULE}`,
        );
      }
      if (stat.isSymbolicLink() || !stat.isFile()) {
        throw new Error(
          `Command helper source must be a regular file: ${token}. ${COMMAND_HELPER_PATH_RULE}`,
        );
      }
      helpers.add(absolute);
    }
  });
  return [...helpers].sort();
}

function commandHelperTokens(command: string, depth = 0): Set<string> {
  if (depth > 4) {
    throw new Error('Command helper sources exceed the supported shell nesting depth.');
  }
  const tokens = shellTokens(command);
  const candidates = new Set(
    tokens.filter((token) => isHelperToken(token) || isDynamicHelperToken(token)),
  );
  for (const token of tokens) {
    const assignment =
      /^(?:--)?(?:config|configuration|manifest|project|recipe|schema|tsconfig)=([^=]+)$/iu.exec(
        token,
      );
    const value = assignment?.[1];
    if (
      value &&
      (isHelperToken(value) || isConfigInputToken(value) || isDynamicHelperToken(value))
    ) {
      candidates.add(value);
    }
  }
  for (let index = 0; index < tokens.length - 1; index += 1) {
    if (!isScriptInterpreter(tokens[index]!)) continue;
    const option = tokens[index + 1]!;
    if (
      isShellInterpreter(tokens[index]!) &&
      /^-[a-z]*c[a-z]*$/iu.test(option) &&
      tokens[index + 2]
    ) {
      for (const nested of commandHelperTokens(tokens[index + 2]!, depth + 1)) {
        candidates.add(nested);
      }
      continue;
    }
    if (!option.startsWith('-')) candidates.add(option);
  }
  return candidates;
}

function visitRecipeValues(value: unknown, visit: (value: unknown) => void): void {
  visit(value);
  if (Array.isArray(value)) {
    for (const child of value) visitRecipeValues(child, visit);
    return;
  }
  if (!isRecord(value)) return;
  for (const child of Object.values(value)) visitRecipeValues(child, visit);
}

function isHelperToken(token: string): boolean {
  return (
    !token.startsWith('-') &&
    !token.includes('=') &&
    !/^[a-z][a-z0-9+.-]*:\/\//iu.test(token) &&
    /^\S+\.(?:cjs|mjs|js|jsx|ts|tsx|sh|py)$/u.test(token)
  );
}

function isDynamicHelperToken(token: string): boolean {
  return (
    !token.startsWith('-') &&
    !/^[a-z][a-z0-9+.-]*:\/\//iu.test(token) &&
    /[$`{}]/u.test(token) &&
    HELPER_EXTENSION_PATTERN.test(token)
  );
}

function isConfigInputToken(token: string): boolean {
  return (
    !token.startsWith('-') &&
    !token.includes('=') &&
    /^\S+\.(?:json|json5|ya?ml|toml)$/u.test(token)
  );
}

function isScriptInterpreter(token: string): boolean {
  return /^(?:node|bash|sh|python|python3)$/u.test(path.basename(token));
}

function isShellInterpreter(token: string): boolean {
  return /^(?:bash|sh)$/u.test(path.basename(token));
}

function shellTokens(command: string): string[] {
  const tokens: string[] = [];
  let token = '';
  let quote: "'" | '"' | null = null;
  let escaped = false;
  let substDepth = 0;
  const push = () => {
    if (token) tokens.push(token);
    token = '';
  };
  for (let i = 0; i < command.length; i += 1) {
    const character = command[i]!;
    if (escaped) {
      token += character;
      escaped = false;
      continue;
    }
    if (character === '\\' && quote !== "'") {
      escaped = true;
      continue;
    }
    if (quote) {
      if (character === quote) quote = null;
      else token += character;
      continue;
    }
    if (character === '$' && command[i + 1] === '(') {
      substDepth += 1;
      token += '$(';
      i += 1;
      continue;
    }
    if (substDepth > 0) {
      if (character === '(') substDepth += 1;
      else if (character === ')') substDepth -= 1;
      token += character;
      continue;
    }
    if (character === "'" || character === '"') {
      quote = character;
      continue;
    }
    if (/\s|[;&|<>]/u.test(character)) push();
    else token += character;
  }
  if (quote || escaped) {
    throw new Error('Command helper sources cannot be bound from an unterminated shell token.');
  }
  push();
  return tokens;
}
