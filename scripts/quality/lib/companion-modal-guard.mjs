import { createRequire } from 'node:module';

const ts = createRequire(import.meta.url)('typescript');

/** The primitive every bottom sheet goes through. */
const SHEET_PRIMITIVE = 'components/BottomSheet.tsx';

/**
 * Every file that may render a `<Modal>`. Anything that slides up from the bottom, or is a picker or
 * detail card, uses `<BottomSheet>` instead; add a file here only for a new full-screen viewer or a
 * centered dialog.
 */
export const MODAL_ALLOWLIST = new Set([
  // Primitives
  SHEET_PRIMITIVE,
  'features/quick-actions/QuickActionsModal.tsx',
  // Full-screen viewers and scanners
  'components/BeforeAfterPreview.tsx',
  'components/DocumentViewer.tsx',
  'components/MediaViewer.tsx',
  'components/MobileDiffViewer.tsx',
  'features/clipboard/ClipArtifactModal.tsx',
  'features/native-conversation/components/NativeInteractiveCard.tsx',
  'features/native-conversation/components/NativeSessionNavigatorOverlay.tsx',
  'features/native-conversation/components/NativeVisualCard.tsx',
  'features/settings/components/GatewayPairingScanner.tsx',
  'features/visual-review/components/ImageAnnotatorModal.tsx',
  // Centered dialogs
  'components/WhatsNewModal.tsx',
  'features/fleet/FleetRecoveryControl.tsx',
]);

const MODAL_EXPORTS = new Set(['Modal', 'QuickActionsModal']);
const FAKE_SHEET_NAMES = new Set(['androidSheet', 'androidBackdrop']);
const HANDLE_STYLE = /^(sheet|drag|modal)?(handle|grabber)(row|bar|wrap)?$/i;
const WORTH_PARSING = /Modal|pageSheet|androidSheet|androidBackdrop/;

const isTestFile = (rel) => /\.(test|fixtures)\.tsx?$/.test(rel);

function scanSource(rel, source) {
  const file = ts.createSourceFile(rel, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const found = { modals: [], chrome: [], handles: [] };
  const at = (node) => file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1;

  const visit = (node) => {
    if (ts.isImportSpecifier(node) && !node.isTypeOnly && !node.parent.parent.isTypeOnly) {
      // The imported name, so `import { Modal as Popup }` is still a modal.
      if (MODAL_EXPORTS.has((node.propertyName ?? node.name).text)) found.modals.push(at(node));
    } else if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      if (/(^|\.)(Modal|QuickActionsModal)$/.test(node.tagName.getText(file))) {
        found.modals.push(at(node));
      }
    } else if (ts.isStringLiteralLike(node) && node.text === 'pageSheet') {
      found.chrome.push({ line: at(node), name: 'pageSheet' });
    } else if (ts.isIdentifier(node) && FAKE_SHEET_NAMES.has(node.text)) {
      found.chrome.push({ line: at(node), name: node.text });
    } else if (
      ts.isPropertyAssignment(node) &&
      ts.isObjectLiteralExpression(node.initializer) &&
      HANDLE_STYLE.test(node.name.getText(file))
    ) {
      found.handles.push({ line: at(node), name: node.name.getText(file) });
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
}

/** Violations of the one-bottom-sheet rule in one companion source file. */
export function findFakeSheets(rel, source) {
  if (isTestFile(rel) || !WORTH_PARSING.test(source)) return [];
  const { modals, chrome, handles } = scanSource(rel, source);
  const violations = [];
  if (modals.length > 0 && !MODAL_ALLOWLIST.has(rel)) {
    violations.push({
      file: rel,
      line: modals[0],
      message: '<Modal> outside the allowlist; use <BottomSheet> from components/BottomSheet',
    });
  }
  if (rel === SHEET_PRIMITIVE) return violations;
  for (const { line, name } of chrome) {
    violations.push({ file: rel, line, message: `fake bottom-sheet chrome "${name}"` });
  }
  if (modals.length > 0) {
    for (const { line, name } of handles) {
      violations.push({
        file: rel,
        line,
        message: `decorative sheet handle "${name}" in a <Modal>`,
      });
    }
  }
  return violations;
}
