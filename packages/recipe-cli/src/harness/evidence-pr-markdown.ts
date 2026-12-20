// What a pull request says about a bundle kept in a folder: the shared evidence section, and where
// its page is.
import {
  evidenceBundleId,
  type EvidenceReviewBundle,
  renderEvidencePrSummary,
} from '@farmslot/protocol';

/** Mode `off` writes no page, so its text names none. */
export function renderEvidencePrMarkdown(bundle: EvidenceReviewBundle, runPassed: boolean): string {
  const summary = renderEvidencePrSummary(bundle, undefined, runPassed);
  if (bundle.policy.mode === 'off') return `${summary}\n`;
  const id = evidenceBundleId(bundle).replace('sha256:', '');
  return `${summary}

Evidence page: \`bundles/${id}/index.html\` in the evidence folder. It opens in any browser.
`;
}
