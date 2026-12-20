// What a pull request says about a bundle kept in a folder: the shared evidence section, and where
// its page is.
import {
  evidenceBundleId,
  type EvidenceReviewBundle,
  renderEvidencePrSummary,
} from '@farmslot/protocol';

export function renderEvidencePrMarkdown(bundle: EvidenceReviewBundle, runPassed: boolean): string {
  const id = evidenceBundleId(bundle).replace('sha256:', '');
  return `${renderEvidencePrSummary(bundle, undefined, runPassed)}

Evidence page: \`bundles/${id}/index.html\` in the evidence folder. It opens in any browser.
`;
}
