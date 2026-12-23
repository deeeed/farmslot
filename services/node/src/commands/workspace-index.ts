import { WorkspaceIndexer } from '@farmslot/capabilities/workspace-index';
import type {
  NodeFsIndexParams,
  NodeFsReadFilesParams,
  WorkspaceIndexResult,
} from '@farmslot/protocol';

const workspaceIndexer = new WorkspaceIndexer();

function optional<T>(
  params: Record<string, unknown>,
  name: string,
  known: (value: unknown) => value is T,
): T | undefined {
  const value = params[name];
  if (value === undefined) return undefined;
  if (!known(value)) throw new Error(`fs.index ${name} has the wrong type`);
  return value;
}
const isText = (value: unknown): value is string => typeof value === 'string';
const isFlag = (value: unknown): value is boolean => typeof value === 'boolean';

export function fsIndex(params: Record<string, unknown>): Promise<WorkspaceIndexResult> {
  if (!isText(params.root) || !params.root) throw new Error('Missing required param: root');
  const request: NodeFsIndexParams = {
    root: params.root,
    taskDir: optional(params, 'taskDir', isText),
    since: optional(params, 'since', isText),
    accept: optional(params, 'accept', isText),
    unwatched: optional(params, 'unwatched', isFlag),
    summary: optional(params, 'summary', isFlag),
  };
  return workspaceIndexer.read(request);
}

export function readFilesParams(params: Record<string, unknown>): NodeFsReadFilesParams {
  if (!Array.isArray(params.files)) throw new Error('Missing required array param: files');
  const files = params.files.map((entry: unknown) => {
    const file = entry as Record<string, unknown>;
    if (typeof file.root !== 'string' || typeof file.relPath !== 'string') {
      throw new Error('fs.readFiles entries require string root and relPath');
    }
    return { root: file.root, relPath: file.relPath };
  });
  return { files };
}
