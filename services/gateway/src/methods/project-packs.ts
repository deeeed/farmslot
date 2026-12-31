// project-packs.ts: farm import, update, export and update checks (ADR-089). Every value that
// reaches the child process is checked here first; a refused URL is never repeated.
import * as fs from 'node:fs';
import path from 'node:path';

import {
  isPackRef,
  isRecord,
  type PackPreferences,
  packUrlFromInput,
  PROJECT_ARCHIVE_MAX_BYTES,
  type ProjectExportResult,
  type ProjectOperation,
  type ProjectOperationErrorCode,
  type ProjectSourceStatusResult,
} from '@farmslot/protocol';

import { GatewayMethodError } from '../core/method-error.js';
import {
  assertNoActivePrepares,
  packUpdateChecks,
  projectOperations,
} from '../host-services/farm-packs.js';
import { projectSources } from '../host-services/installed-packs.js';
import { operationMissing } from '../host-services/project-operations.js';
import { publishConfigurationResources } from '../resources/configuration-changes.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const NAME = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;
const SLOTS = /^(?:[a-zA-Z0-9][a-zA-Z0-9._-]*=)?\d{1,2}$/;
const PREFERENCES_TIMEOUT_MS = 30_000;
const EXPORT_TIMEOUT_MS = 2 * 60_000;

type Params = Record<string, unknown>;

function refuse(message: string, code: ProjectOperationErrorCode | 'INVALID_PARAMS'): never {
  throw new GatewayMethodError(code, message);
}
const invalid = (message: string): never => refuse(message, 'INVALID_PARAMS');

function record(value: unknown, what = 'params'): Params {
  return isRecord(value) ? value : invalid(`${what} must be an object`);
}

function matching(value: unknown, name: string, pattern: RegExp): string {
  return typeof value === 'string' && pattern.test(value)
    ? value
    : invalid(`${name} is missing or invalid`);
}

function list(value: unknown, name: string, pattern: RegExp): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > 5_000) return invalid(`${name} must be a list`);
  return value.map((entry) => matching(entry, name, pattern));
}

function flag(value: unknown, name: string): boolean | undefined {
  return value === undefined || typeof value === 'boolean'
    ? value
    : invalid(`${name} must be true or false`);
}

function packRef(value: unknown): string | undefined {
  if (value === undefined || value === '') return undefined;
  return typeof value === 'string' && value.length <= 255 && isPackRef(value)
    ? value
    : refuse('that is not a branch, tag or commit name', 'REF_MISSING');
}

function preferences(value: unknown): PackPreferences | undefined {
  if (value === undefined) return undefined;
  const { autoCheckUpdates, allowAutoUpdateHook } = record(value, 'preferences');
  const check = flag(autoCheckUpdates, 'autoCheckUpdates');
  const hook = flag(allowAutoUpdateHook, 'allowAutoUpdateHook');
  return {
    ...(check === undefined ? {} : { autoCheckUpdates: check }),
    ...(hook === undefined ? {} : { allowAutoUpdateHook: hook }),
  };
}

/** An uploaded archive, by what its bytes are rather than what its name says. */
function archiveUpload({ name, contentBase64 }: Params): {
  name: string;
  file: string;
  bytes: Buffer;
} {
  if (typeof contentBase64 !== 'string') return invalid('the archive has no content');
  if (contentBase64.length > Math.ceil(PROJECT_ARCHIVE_MAX_BYTES / 3) * 4)
    refuse('the archive is larger than 10 MiB', 'PACK_INVALID');
  const bytes = Buffer.from(contentBase64, 'base64');
  const zip = bytes.subarray(0, 2).toString('latin1') === 'PK';
  const gzip = bytes[0] === 0x1f && bytes[1] === 0x8b;
  if (!zip && !gzip) refuse('the file is neither a .zip nor a .tar.gz archive', 'PACK_INVALID');
  return {
    name: typeof name === 'string' ? path.basename(name).slice(0, 120) : 'archive',
    file: zip ? 'upload.zip' : 'upload.tar.gz',
    bytes,
  };
}

function importPlan(operationId: string, params: Params): ProjectOperation {
  const operations = projectOperations();
  const source = record(params.source, 'source');
  const options = {
    projects: list(params.projects, 'projects', NAME),
    slots: list(params.slots, 'slots', SLOTS),
    claim: params.claim === undefined ? undefined : matching(params.claim, 'claim', NAME),
  };
  if (source.kind === 'archive') {
    const { name, file, bytes } = archiveUpload(source);
    const operation = { operationId, kind: 'import', source: { archive: name } } as const;
    const upload = path.join(operations.open(operation), file);
    fs.writeFileSync(upload, bytes, { mode: 0o600 });
    return operations.plan(operation, { kind: 'import', source: upload, ...options });
  }
  if (source.kind !== 'git') invalid('source.kind must be git or archive');
  const url = typeof source.url === 'string' ? packUrlFromInput(source.url) : undefined;
  if (!url)
    return refuse(
      'the pack must be an https:// or git@ (SSH) repository URL without a username, password or token; keep credentials in the Git credential helper or SSH agent of the gateway machine',
      'SOURCE_REFUSED',
    );
  const ref = packRef(source.ref);
  const operation = {
    operationId,
    kind: 'import',
    source: { url, ...(ref ? { ref } : {}) },
  } as const;
  operations.open(operation);
  return operations.plan(operation, { kind: 'import', source: url, ref, ...options });
}

function updatePlan(operationId: string, params: Params): ProjectOperation {
  const project = matching(params.project, 'project', NAME);
  const ref = packRef(params.ref);
  const operation = {
    operationId,
    kind: 'update',
    source: { project, ...(ref ? { ref } : {}) },
  } as const;
  projectOperations().open(operation);
  return projectOperations().plan(operation, { kind: 'update', project, ref });
}

function applyPlan(operation: ProjectOperation, params: Params): ProjectOperation {
  if (params.acceptScripts !== true)
    invalid('acceptScripts must be true: the scripts in the plan run as the gateway user');
  if (operation.state === 'planned')
    assertNoActivePrepares(operation.plan?.projects.map(({ name }) => name) ?? []);
  const importing = operation.kind === 'import';
  return projectOperations().apply(operation.operationId, {
    planId: matching(params.planId, 'planId', /^[\w-]{1,128}$/),
    overwriteLocal: list(params.overwriteLocal, 'overwriteLocal', /^projects\/.+/),
    ...(importing
      ? { noSetup: flag(params.noSetup, 'noSetup'), preferences: preferences(params.preferences) }
      : {}),
  });
}

function step(
  kind: ProjectOperation['kind'],
  value: unknown,
  plan: (operationId: string, params: Params) => ProjectOperation,
): ProjectOperation {
  const params = record(value);
  const operationId = matching(params.operationId, 'operationId', UUID);
  const known = projectOperations().find(operationId);
  if (known && known.kind !== kind) invalid(`that operation is an ${known.kind}`);
  if (params.step === 'plan') return known ?? plan(operationId, params);
  if (params.step !== 'apply') invalid('step must be plan or apply');
  if (!known) throw operationMissing();
  return applyPlan(known, params);
}

export const projectImport = (params: unknown) => step('import', params, importPlan);
export const projectUpdate = (params: unknown) => step('update', params, updatePlan);

export function projectOperation(params: unknown): ProjectOperation {
  const operationId = matching(record(params).operationId, 'operationId', UUID);
  const found = projectOperations().find(operationId);
  if (!found) throw operationMissing();
  return found;
}

export const projectSourceStatus = (): ProjectSourceStatusResult => ({
  projects: projectSources(),
});

export async function projectCheckUpdates(value: unknown): Promise<ProjectSourceStatusResult> {
  const params = record(value);
  const project = matching(params.project, 'project', NAME);
  const chosen = preferences(params.preferences);
  if (chosen) {
    await projectOperations().run(
      () => ({ kind: 'preferences', project, preferences: chosen }),
      PREFERENCES_TIMEOUT_MS,
      () => publishConfigurationResources(),
    );
  } else await packUpdateChecks().check([project]);
  return projectSourceStatus();
}

export async function projectExport(value: unknown): Promise<ProjectExportResult> {
  const params = record(value);
  const project = matching(params.project, 'project', NAME);
  const format = params.format === 'zip' ? 'zip' : 'tar.gz';
  const name = `${project}.${format}`;
  return projectOperations().run(
    (dir) => ({
      kind: 'export',
      project,
      out: path.join(dir, name),
      wholePack: flag(params.wholePack, 'wholePack'),
      includeLearnings: flag(params.includeLearnings, 'includeLearnings'),
    }),
    EXPORT_TIMEOUT_MS,
    (outcome, dir) => {
      if (outcome.type !== 'exported')
        return refuse('the export wrote no file', 'OPERATION_FAILED');
      const content = fs.readFileSync(path.join(dir, name));
      return { name, ...outcome.result, contentBase64: content.toString('base64') };
    },
  );
}
