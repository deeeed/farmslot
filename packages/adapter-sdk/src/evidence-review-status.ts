import {
  type AcceptanceCriterionView,
  acceptanceRowEvidenceClass,
  type AcceptanceStatusLedger,
  isRecord,
  type RecipeClaimEvidence,
  type RecordedEvidencePackageInput,
} from '@farmslot/protocol';

export interface EvidenceReviewIssue {
  message: string;
  /** Number of reader/validator messages represented by this issue. */
  count: number;
}

export interface EvidenceReviewPackageStatus {
  reasonCode?: 'evidence-package-unverifiable' | 'evidence-contract-unsupported';
  status: 'Valid' | 'Legacy' | 'Invalid' | 'Replaced' | 'Not run';
  /** Red requires an identified current-contract package, never an unknown read. */
  tone: 'success' | 'info' | 'error';
  /** Relative to the run's artifacts, independent of media transport paths. */
  path: string;
  summary: string;
  action?: string;
  issues: readonly EvidenceReviewIssue[];
}

const requiredFiles = ['summary.json', 'trace.json', 'artifact-manifest.json'] as const;

function missingPackageFiles(pkg: RecordedEvidencePackageInput | undefined): string[] {
  if (!pkg) return [];
  const missingCore = requiredFiles.filter((file) => !pkg.artifactPaths?.includes(file));
  return [
    ...missingCore,
    ...(pkg.recipe && !pkg.artifactPaths?.includes('recipe-resolution.json')
      ? ['recipe-resolution.json']
      : []),
  ];
}

function missingFileForMessage(missing: readonly string[], message: string): string | undefined {
  return missing.find(
    (file) =>
      message === `Missing required Recipe v1 artifact ${file}.` ||
      message === `Recipe artifact package must include ${file}.` ||
      message.startsWith(`${file} must be `),
  );
}

/** Avoid repeating identical or per-missing-file validator errors across server and client reads. */
export function dedupeEvidenceReviewErrors(
  pkg: RecordedEvidencePackageInput | undefined,
  readErrors: readonly string[] | undefined,
  findings: readonly { severity: string; message: string }[],
): string[] {
  const base = [...(readErrors ?? [])];
  const seenMessages = new Set(base);
  const missing = missingPackageFiles(pkg);
  const coveredMissingFiles = new Set(
    base.flatMap((message) => {
      const file = missingFileForMessage(missing, message);
      return file ? [file] : [];
    }),
  );
  for (const finding of findings) {
    if (finding.severity !== 'error' || seenMessages.has(finding.message)) continue;
    const missingFile = missingFileForMessage(missing, finding.message);
    if (missingFile && coveredMissingFiles.has(missingFile)) continue;
    seenMessages.add(finding.message);
    if (missingFile) coveredMissingFiles.add(missingFile);
    base.push(finding.message);
  }
  return base;
}

/** True when every verdict in a ledger comes from qualified parent inheritance rather than local proof. */
export function isAllInheritedLedger(ledger: AcceptanceStatusLedger | null | undefined): boolean {
  return Boolean(
    ledger?.criteria.length &&
    ledger.criteria.every((criterion) => Boolean(criterion.inheritedFrom)),
  );
}

export function shouldShowNoRecipeStatus(
  noRecipeExpected: boolean | undefined,
  evidencePending: boolean | undefined,
  ledger: AcceptanceStatusLedger | null | undefined,
): boolean {
  return Boolean(noRecipeExpected && !evidencePending && !isAllInheritedLedger(ledger));
}

export function needsRetainedExecutionPackage(
  ledger: AcceptanceStatusLedger | null | undefined,
  pkg: RecordedEvidencePackageInput | undefined,
  evidencePending: boolean | undefined,
): boolean {
  return Boolean(
    ledger?.schemaVersion === 2 && !pkg && !evidencePending && !isAllInheritedLedger(ledger),
  );
}

export function resolveVerdictRecording(
  ledger: AcceptanceStatusLedger | null | undefined,
  packagePath: string | undefined,
  artifactPrefix: string | undefined,
  replaced: boolean,
): { label: string; replacedBy?: string } | null {
  const ledgerRecording = ledger?.criteria
    .filter(({ inheritedFrom }) => !inheritedFrom)
    .flatMap(({ evidence }) => evidence ?? [])
    .map(recipeRecordingLabel)
    .find(Boolean);
  const packageRecording = recipeRecordingLabel(packagePath ?? artifactPrefix);
  if (replaced) {
    return {
      label: packageRecording ?? 'Gate recording',
      replacedBy: ledgerRecording ?? 'a newer recording',
    };
  }
  const label = packageRecording ?? ledgerRecording;
  return label ? { label } : null;
}

/** The ledger's mismatch, which a `Replaced` status already explains. */
export const REPLACED_RECORDING_MESSAGE = 'The task ledger belongs to another recipe execution.';

/**
 * "Recording 15:26" from a recipe-runs directory (`…/20261101072653297-84101/…`). The stamp
 * is UTC (`toISOString`); the label shows the viewer's local time, like the other run times.
 */
export function recipeRecordingLabel(path: string | undefined): string | undefined {
  const stamp = path?.match(/(?:^|\/)(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})\d{5}-\d+(?:\/|$)/u);
  if (!stamp) return undefined;
  const [year, month, day, hours, minutes] = stamp.slice(1).map(Number) as [
    number,
    number,
    number,
    number,
    number,
  ];
  const time = new Date(Date.UTC(year, month - 1, day, hours, minutes));
  const pad = (value: number) => String(value).padStart(2, '0');
  return `Recording ${pad(time.getHours())}:${pad(time.getMinutes())}`;
}

function notRunPackageStatus(path: string): EvidenceReviewPackageStatus {
  return {
    status: 'Not run',
    tone: 'info',
    path,
    summary: 'No recipe execution on this follow-up run',
    issues: [],
  };
}

/** Presentation only. Raw reader/validator failures continue to refuse measured proof. */
export function evidenceReviewPackageStatus(
  pkg: RecordedEvidencePackageInput | undefined,
  packagePath: string | undefined,
  messages: readonly string[],
  contractVersion = 1,
  /** A newer recording replaced this package: its findings belong to old evidence. */
  replacedBy?: string,
  options?: { noRecipeExpected?: boolean },
): EvidenceReviewPackageStatus | null {
  const normalizedPath =
    (packagePath ?? '.').replace(/^artifacts\//u, '').replace(/\/$/u, '') || '.';
  if (!pkg && !messages.length)
    return options?.noRecipeExpected ? notRunPackageStatus(normalizedPath) : null;
  const missing = missingPackageFiles(pkg);
  const grouped = new Map<string, EvidenceReviewIssue>();
  for (const message of messages) {
    if (replacedBy && message === REPLACED_RECORDING_MESSAGE) continue;
    const file = missingFileForMessage(missing, message);
    const label = file ? `Missing ${file}` : message;
    const issue = grouped.get(label);
    if (issue) issue.count++;
    else grouped.set(label, { message: label, count: 1 });
  }
  const current = Boolean(
    (isRecord(pkg?.summary) && pkg.summary.version === 1) ||
    (isRecord(pkg?.manifest) && pkg.manifest.version === 1) ||
    (isRecord(pkg?.invocation) && pkg.invocation.version === 1) ||
    pkg?.claims?.schemaVersion === 2 ||
    (isRecord(pkg?.summary) && pkg.summary.recipeRunId) ||
    pkg?.artifactPaths?.includes('recipe-invocation.json'),
  );
  const legacy = Boolean(contractVersion === 0 && pkg && !current);
  const unsupported = contractVersion !== 0 && contractVersion !== 1;
  const status = legacy
    ? 'Legacy'
    : replacedBy
      ? 'Replaced'
      : grouped.size || unsupported
        ? 'Invalid'
        : 'Valid';
  const otherIssues = grouped.size
    ? ` · ${grouped.size} other issue${grouped.size === 1 ? '' : 's'}`
    : '';
  return {
    status,
    tone: status === 'Invalid' ? 'error' : status === 'Valid' ? 'success' : 'info',
    ...(status === 'Invalid'
      ? {
          reasonCode: unsupported
            ? ('evidence-contract-unsupported' as const)
            : ('evidence-package-unverifiable' as const),
        }
      : {}),
    path: normalizedPath,
    summary: legacy
      ? `Recorded before Recipe v1: not machine-checkable${missing.length ? ` (missing ${missing.join(', ')})` : ''}; media untimed`
      : replacedBy
        ? `Evidence replaced by ${replacedBy.replace(/^Recording/u, 'recording')}${otherIssues}`
        : unsupported
          ? 'The recorded run evidence contract is unsupported; measured proof unavailable'
          : status === 'Invalid'
            ? `${grouped.size} evidence issue${grouped.size === 1 ? '' : 's'}; measured proof unavailable`
            : 'Recipe evidence is machine-checkable',
    ...(status === 'Invalid' || status === 'Replaced'
      ? { action: 'Refresh the gate package or re-run the recipe.' }
      : {}),
    issues: [...grouped.values()],
  };
}

export function claimCaption(claim: AcceptanceCriterionView): string {
  const status = claim.status;
  return status
    ? [
        claim.id,
        status.verdict,
        ...(status.engineVerdict ? [`engine: ${status.engineVerdict}`, status.note ?? ''] : []),
        [status.proofMode ?? 'no proof mode', status.evidenceClass ?? []].flat().join(' · '),
        status.recipeNodes.length ? `node ${status.recipeNodes.join(', ')}` : 'no recipe node',
      ].join(' · ')
    : `${claim.id} · not assessed`;
}

/** One package holds one case of a QA criterion; the task row carries the class of them all. */
export function withRowEvidenceClass<T extends Pick<RecipeClaimEvidence, 'id' | 'evidenceClass'>>(
  claim: T,
  ledger: AcceptanceStatusLedger | null | undefined,
): T {
  const row = ledger?.criteria.find(({ id }) => id === claim.id);
  if (!row) return claim;
  return { ...claim, evidenceClass: acceptanceRowEvidenceClass(row, claim.evidenceClass) };
}
