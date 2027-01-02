import { isRecord } from '@farmslot/protocol';

import { reachableNodes } from '../core/graph.js';

export interface StaticSwitchNode extends Record<string, unknown> {
  action: string;
  next?: string;
  default?: string;
  cases?: Record<string, string>;
}

export type StaticParamsSchema = {
  properties?: Record<string, { default?: unknown }>;
};

const PARAM_TEMPLATE_RE = /^\{\{\s*params\.([A-Za-z0-9_]+)\s*\}\}$/u;

export function projectParamsSchema(value: unknown): StaticParamsSchema | undefined {
  if (!isRecord(value) || !isRecord(value.paramsSchema)) return undefined;
  if (!isRecord(value.paramsSchema.properties)) return {};
  const properties: Record<string, { default?: unknown }> = {};
  for (const [key, prop] of Object.entries(value.paramsSchema.properties)) {
    properties[key] = isRecord(prop) && 'default' in prop ? { default: prop.default } : {};
  }
  return { properties };
}

export function staticSwitchTargets(
  node: StaticSwitchNode,
  callParams: Readonly<Record<string, unknown>> | undefined,
  schemaProps: Readonly<Record<string, { default?: unknown }>> | undefined,
): string[] | null {
  if (
    node.action !== 'switch' ||
    !callParams ||
    typeof node.value !== 'string' ||
    !isRecord(node.cases)
  )
    return null;
  const match = PARAM_TEMPLATE_RE.exec(node.value);
  if (!match) return null;
  const paramName = match[1]!;
  const hasExplicit = Object.hasOwn(callParams, paramName);
  const raw = hasExplicit ? callParams[paramName] : schemaProps?.[paramName]?.default;
  if (typeof raw === 'string' && raw.includes('{{')) return null;
  let matched: boolean;
  if (node.is_set !== undefined) {
    if (typeof node.is_set !== 'boolean') return null;
    matched = (raw !== undefined) === node.is_set;
  } else if (node.equals !== undefined && raw !== undefined) {
    if (typeof node.equals === 'string' && node.equals.includes('{{')) return null;
    if (typeof raw !== typeof node.equals) return null;
    matched = raw === node.equals;
  } else {
    return null;
  }
  const chosen = matched ? node.cases.match : node.default;
  return typeof chosen === 'string' ? [chosen] : [];
}

export function reachableStaticNodes<T extends StaticSwitchNode>(
  local: Record<string, T>,
  start: string,
  callParams: Readonly<Record<string, unknown>> | undefined,
  schemaProps: Readonly<Record<string, { default?: unknown }>> | undefined,
): Set<string> {
  if (!callParams) return reachableNodes(local, start);
  const seen = new Set<string>();
  const queue = [start];
  while (queue.length > 0) {
    const id = queue.shift()!;
    if (seen.has(id)) continue;
    const node = local[id];
    if (!node) continue;
    seen.add(id);
    const chosen = staticSwitchTargets(node, callParams, schemaProps);
    const targets = chosen ?? [node.next, node.default, ...Object.values(node.cases ?? {})];
    for (const target of targets) {
      if (typeof target === 'string' && !seen.has(target)) queue.push(target);
    }
  }
  return seen;
}
