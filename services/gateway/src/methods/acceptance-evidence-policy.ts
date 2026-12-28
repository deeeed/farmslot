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
