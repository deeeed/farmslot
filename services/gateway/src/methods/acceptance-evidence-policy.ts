import { readFile } from 'node:fs/promises';
import path from 'node:path';

import { farmslotHome } from '@farmslot/protocol/node/farmslot-home';

export const HASH = /^[a-f0-9]{64}$/;

/** The operator's admission list, price and spend limits for acceptance evidence analysis. */
export interface Policy {
  version: 1;
  price: {
    version: 1;
    provider: string;
    model: string;
    verifiedAt: string;
    source: string;
    inputUsdPerMillion: number;
    outputUsdPerMillion: number;
    maxInputTokens: number;
    maxOutputTokens: number;
  };
  limits: { maxCalls: number; maxUsd: number };
  entries: Array<{
    runId: string;
    criterionId: string;
    snapshotHash: string;
    classification: 'public' | 'synthetic';
    sourceRef: string;
  }>;
}

export async function policy(): Promise<Policy | undefined> {
  let data: unknown;
  try {
    data = JSON.parse(
      await readFile(path.join(farmslotHome(), 'acceptance-evidence-policy.json'), 'utf8'),
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw new Error('Acceptance evidence policy unavailable', { cause: error });
  }
  if (!data || typeof data !== 'object' || Array.isArray(data))
    throw new Error('Acceptance evidence policy unavailable');
  const value = data as Policy;
  if (
    Object.keys(value).some((key) => !['version', 'price', 'limits', 'entries'].includes(key)) ||
    value.version !== 1 ||
    !Array.isArray(value.entries) ||
    value.entries.length > 200 ||
    !value.entries.every(
      (entry) =>
        entry &&
        typeof entry === 'object' &&
        Object.keys(entry).every((key) =>
          ['runId', 'criterionId', 'snapshotHash', 'classification', 'sourceRef'].includes(key),
        ) &&
        typeof entry.runId === 'string' &&
        entry.runId.length <= 200 &&
        typeof entry.criterionId === 'string' &&
        /^AC-[1-9][0-9]*$/.test(entry.criterionId) &&
        typeof entry.sourceRef === 'string' &&
        entry.sourceRef.length <= 300 &&
        HASH.test(entry.snapshotHash) &&
        (entry.classification === 'public'
          ? /^https:\/\/[^\s]+$/.test(entry.sourceRef)
          : entry.classification === 'synthetic' && /^synthetic:[\w./-]+$/.test(entry.sourceRef)),
    ) ||
    !value.limits ||
    Object.keys(value.limits).some((key) => !['maxCalls', 'maxUsd'].includes(key)) ||
    !Number.isSafeInteger(value.limits.maxCalls) ||
    value.limits.maxCalls < 1 ||
    value.limits.maxCalls > 24 ||
    !Number.isFinite(value.limits.maxUsd) ||
    value.limits.maxUsd <= 0 ||
    value.limits.maxUsd > 0.1
  )
    throw new Error('Acceptance evidence policy unavailable');
  return value;
}

export function validPrice(price: Policy['price'], provider: string, model: string): boolean {
  if (
    !price ||
    typeof price !== 'object' ||
    Array.isArray(price) ||
    Object.keys(price).some(
      (key) =>
        ![
          'version',
          'provider',
          'model',
          'verifiedAt',
          'source',
          'inputUsdPerMillion',
          'outputUsdPerMillion',
          'maxInputTokens',
          'maxOutputTokens',
        ].includes(key),
    )
  )
    return false;
  const age = Date.now() - Date.parse(price.verifiedAt);
  return (
    price.version === 1 &&
    price.provider === provider &&
    price.model === model &&
    /^https:\/\/[^\s]+$/.test(price.source) &&
    Number.isFinite(age) &&
    age >= -60_000 &&
    age <= 7 * 86400_000 &&
    Number.isFinite(price.inputUsdPerMillion) &&
    price.inputUsdPerMillion > 0 &&
    Number.isFinite(price.outputUsdPerMillion) &&
    price.outputUsdPerMillion >= 0 &&
    Number.isSafeInteger(price.maxInputTokens) &&
    price.maxInputTokens >= 8192 &&
    price.maxInputTokens <= 65536 &&
    Number.isSafeInteger(price.maxOutputTokens) &&
    price.maxOutputTokens > 0 &&
    price.maxOutputTokens <= 65536
  );
}

export function admitted(
  value: Policy | undefined,
  runId: string,
  criterionId: string,
  snapshotHash: string,
): boolean {
  return Boolean(
    value?.entries.some(
      (entry) =>
        entry.runId === runId &&
        entry.criterionId === criterionId &&
        entry.snapshotHash === snapshotHash,
    ),
  );
}
