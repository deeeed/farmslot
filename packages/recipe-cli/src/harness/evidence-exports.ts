// The harness's run evidence surface: read, bundle, render and serve one run folder.
export {
  type RunEvidenceServer,
  type RunEvidenceServerOptions,
  serveRunEvidence,
} from './commands/view.js';
export { bundleRunEvidence, type RunEvidenceBundle } from './evidence-bundle.js';
export { renderEvidencePrMarkdown } from './evidence-pr-markdown.js';
export { runEvidenceRevision } from './evidence-revision.js';
export {
  isRecipeRunFolder,
  listRunEvidenceHistory,
  readRunEvidenceView,
  runEvidenceSignature,
  runEvidenceViewHint,
} from './evidence-view.js';
export {
  DEFAULT_RUN_EVIDENCE_SECTIONS,
  escapeHtml,
  loadRunEvidenceTemplate,
  renderRunEvidencePage,
  renderRunHistoryPage,
  type RunEvidenceHistoryEntry,
  type RunEvidencePageContext,
  type RunEvidencePageOptions,
  type RunEvidenceSection,
  type RunEvidenceTemplate,
} from '@farmslot/evidence-viewer';
