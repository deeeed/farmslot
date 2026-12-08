import type { RepeatReviewContext } from '@farmslot/protocol';

export function previousReviewMarkdown(context: RepeatReviewContext): string {
  const findings = context.unresolvedFindings.length
    ? context.unresolvedFindings
        .map(
          (finding) =>
            `- ${finding.file}${finding.line ? `:${finding.line}` : ''} — ${finding.description}`,
        )
        .join('\n')
    : '- None recorded.';
  const artifacts = context.artifactRefs.length
    ? context.artifactRefs
        .map((artifact) => `- \`${artifact.path}\` — ${artifact.purpose}`)
        .join('\n')
    : '- None inherited.';
  const evidence = context.farmslotEvidenceRefs.length
    ? context.farmslotEvidenceRefs
        .map((artifact) => `- \`${artifact.path}\` — ${artifact.purpose}`)
        .join('\n')
    : '- No originating Farmslot evidence is linked.';
  return `# Previous review context

- Chain: \`${context.chainId}\`, generation ${context.generation}
- Prior run: \`${context.priorRunId}\` (family \`${context.priorFamilyId}\`)
- Pull request: \`${context.repository}#${context.prNumber}\`
- Prior reviewed head: \`${context.priorReviewedHeadSha ?? 'unavailable'}\`
- Current head: \`${context.currentHeadSha}\`
- Prior verdict: ${context.verdict}
- Review mode: ${context.mode}
- Validation depth: ${context.validationDepth}
${context.warmUnavailableReason ? `- Incremental unavailable: ${context.warmUnavailableReason}\n` : ''}
## Unresolved findings

${findings}

## Prior review artifacts

${artifacts}

## Originating Farmslot evidence

${evidence}
`;
}
