// Secrets an evidence sink needs sent to it (ADR-082). `credentials.json` keeps one-way hashes of
// what others present to Farmslot; these are what Farmslot presents to a bucket or an artifact
// service, so each is a private file beside the store, or a variable of the publishing process.
import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';

import { currentFarmPaths } from '@farmslot/protocol/node/farm-paths';

/** The same names `evidence.publish.credential` accepts; each is safe as a file name. */
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
/** `*.secret` is the name the blind-trial sandbox and the file denylist already keep private. */
const FILE = /^evidence-.+\.secret$/u;
const VARIABLE_PREFIX = 'FARMSLOT_EVIDENCE_TOKEN_';
/** One line, without spaces: what every sink credential is. */
const VALUE = /^[\x21-\x7e]+$/u;
/** The scrubbers leave shorter values alone, so one could reach a page unseen. */
const MIN_PART = 8;

function refuse(message: string): never {
  throw Object.assign(new Error(message), { code: 'SINK_CREDENTIAL_INVALID' });
}

function assertName(name: string): void {
  if (!NAME.test(name)) refuse('A sink credential name takes letters, digits, ".", "_" and "-".');
}

function assertValue(value: string): void {
  if (!VALUE.test(value)) refuse('The secret must be one line of printable ASCII, without spaces.');
  if (value.split(':').some((part) => part.length < MIN_PART))
    refuse(
      `The secret, and each part of it between colons, needs at least ${MIN_PART} characters.`,
    );
}

const configDir = (env: NodeJS.ProcessEnv) => currentFarmPaths('node', env).config;

export function sinkCredentialPath(name: string, env: NodeJS.ProcessEnv = process.env): string {
  assertName(name);
  return join(configDir(env), `evidence-${name}.secret`);
}

/** One variable per name, so a project can only be sent the secret it names. */
export function sinkCredentialVariable(name: string): string {
  assertName(name);
  return `${VARIABLE_PREFIX}${name.toUpperCase().replace(/[^A-Z0-9]/gu, '_')}`;
}

function readSecretFile(file: string): string {
  const stats = statSync(file);
  if (!stats.isFile()) refuse(`${file} is not a file.`);
  if (process.platform !== 'win32' && stats.mode & 0o077)
    refuse(`${file} can be read by other users. Run: chmod 600 ${file}`);
  return readFileSync(file, 'utf8').trim();
}

/** The variable when set, else the stored file. No error repeats any part of the value. */
export function readSinkCredential(name: string, env: NodeJS.ProcessEnv = process.env): string {
  const variable = sinkCredentialVariable(name);
  const file = sinkCredentialPath(name, env);
  const fromEnv = env[variable]?.trim();
  const value = fromEnv || (existsSync(file) ? readSecretFile(file) : '');
  if (!value)
    refuse(
      `No secret is stored for the credential ${name}. Pipe it to \`farmslot credential sink ${name}\`, or set ${variable}.`,
    );
  assertValue(value);
  return value;
}

/** Stores one secret for this user only, whole or not at all. Returns its path. */
export function writeSinkCredential(
  name: string,
  secret: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const file = sinkCredentialPath(name, env);
  const value = secret.trim();
  assertValue(value);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const partial = `${file}.${randomUUID()}.tmp`;
  try {
    writeFileSync(partial, `${value}\n`, { mode: 0o600, flag: 'wx' });
    chmodSync(partial, 0o600);
    renameSync(partial, file);
  } finally {
    rmSync(partial, { force: true });
  }
  return file;
}

/** Whether there was one to remove. */
export function removeSinkCredential(name: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const file = sinkCredentialPath(name, env);
  if (!existsSync(file)) return false;
  rmSync(file);
  return true;
}

/** Every sink secret this host holds, whole and by its `:` parts, for a scrubber to refuse. */
export function sinkCredentialSecrets(
  env: NodeJS.ProcessEnv = process.env,
  dir = configDir(env),
): string[] {
  const stored = existsSync(dir)
    ? readdirSync(dir)
        .filter((name) => FILE.test(name))
        .map((name) => readFileSync(join(dir, name), 'utf8').trim())
    : [];
  const exported = Object.entries(env).flatMap(([name, value]) =>
    name.startsWith(VARIABLE_PREFIX) && value ? [value.trim()] : [],
  );
  return [
    ...new Set([...stored, ...exported].flatMap((value) => [value, ...value.split(':')])),
  ].filter(Boolean);
}
