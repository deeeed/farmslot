import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const SCRIPT_PATH = fileURLToPath(new URL('./check-companion-structure.mjs', import.meta.url));

function makeLines(count) {
  return `${Array.from({ length: count }, (_, idx) => `export const line${idx} = ${idx};`).join('\n')}\n`;
}

test('current apps/companion passes strict structure check', () => {
  const res = spawnSync(process.execPath, [SCRIPT_PATH, '--strict', '--scope', 'all'], {
    encoding: 'utf8',
  });
  assert.equal(res.status, 0, res.stderr + res.stdout);
  assert.match(res.stdout, /companion structure \(all, strict\): ok/);
});

test('strict mode blocks new oversized (tabs) and *-panels files and blocks growth of frozen legacy files', (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'companion-structure-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const companionSrc = path.join(dir, 'src');
  mkdirSync(path.join(companionSrc, 'app/(tabs)'), { recursive: true });
  mkdirSync(path.join(companionSrc, 'features/demo/components'), { recursive: true });

  const baselinePath = path.join(dir, 'large-files-baseline.json');
  writeFileSync(
    baselinePath,
    JSON.stringify({
      version: 1,
      thresholds: { code: 500, other: 1000 },
      files: {
        'apps/companion/src/app/(tabs)/legacy-tab.tsx': 700,
        'apps/companion/src/features/demo/components/legacy-panels.tsx': 900,
      },
    }),
  );

  writeFileSync(path.join(companionSrc, 'app/(tabs)/legacy-tab.tsx'), makeLines(700));
  writeFileSync(
    path.join(companionSrc, 'features/demo/components/legacy-panels.tsx'),
    makeLines(900),
  );
  writeFileSync(path.join(companionSrc, 'app/(tabs)/small-tab.tsx'), makeLines(499));
  writeFileSync(
    path.join(companionSrc, 'features/demo/components/small-panels.tsx'),
    makeLines(500),
  );

  // At frozen caps: passes with warnings
  const ok = spawnSync(
    process.execPath,
    [SCRIPT_PATH, '--strict', '--scope', 'all', '--root', companionSrc, '--baseline', baselinePath],
    { encoding: 'utf8' },
  );
  assert.equal(ok.status, 0, ok.stderr + ok.stdout);
  assert.match(ok.stdout, /WARN \[tab-route\] app\/\(tabs\)\/legacy-tab\.tsx: 700 lines/);
  assert.match(
    ok.stdout,
    /WARN \[panel\] features\/demo\/components\/legacy-panels\.tsx: 900 lines/,
  );

  // New (tabs) file > 500 LOC fails
  writeFileSync(path.join(companionSrc, 'app/(tabs)/new-bloated.tsx'), makeLines(501));
  const newTabFail = spawnSync(
    process.execPath,
    [SCRIPT_PATH, '--strict', '--scope', 'all', '--root', companionSrc, '--baseline', baselinePath],
    { encoding: 'utf8' },
  );
  assert.equal(newTabFail.status, 1, 'new (tabs)/*.tsx > 500 LOC must fail');
  assert.match(newTabFail.stdout, /FAIL \[tab-route\] app\/\(tabs\)\/new-bloated\.tsx: 501 lines/);
  rmSync(path.join(companionSrc, 'app/(tabs)/new-bloated.tsx'));

  // New *-panels.tsx file > 500 LOC fails
  writeFileSync(path.join(companionSrc, 'features/demo/components/new-panels.tsx'), makeLines(501));
  const newPanelFail = spawnSync(
    process.execPath,
    [SCRIPT_PATH, '--strict', '--scope', 'all', '--root', companionSrc, '--baseline', baselinePath],
    { encoding: 'utf8' },
  );
  assert.equal(newPanelFail.status, 1, 'new *-panels.tsx > 500 LOC must fail');
  assert.match(
    newPanelFail.stdout,
    /FAIL \[panel\] features\/demo\/components\/new-panels\.tsx: 501 lines/,
  );
  rmSync(path.join(companionSrc, 'features/demo/components/new-panels.tsx'));

  // Frozen legacy tab growing by +1 line fails
  writeFileSync(path.join(companionSrc, 'app/(tabs)/legacy-tab.tsx'), makeLines(701));
  const growTabFail = spawnSync(
    process.execPath,
    [SCRIPT_PATH, '--strict', '--scope', 'all', '--root', companionSrc, '--baseline', baselinePath],
    { encoding: 'utf8' },
  );
  assert.equal(growTabFail.status, 1, 'frozen legacy tab growing by +1 line must fail');
  assert.match(
    growTabFail.stdout,
    /FAIL \[tab-route\] app\/\(tabs\)\/legacy-tab\.tsx: 701 lines \(frozen legacy cap 700/,
  );
});

const sheetCheck = (t, files) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'companion-sheets-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const [rel, source] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    writeFileSync(path.join(dir, rel), source);
  }
  return spawnSync(process.execPath, [SCRIPT_PATH, '--strict', '--root', dir], {
    encoding: 'utf8',
  });
};

test('strict mode blocks a fake bottom sheet built on <Modal>', (t) => {
  const res = sheetCheck(t, {
    'features/demo/FakeSheet.tsx': [
      "import { Modal, StyleSheet, View } from 'react-native';",
      'export const FakeSheet = ({ ios }) => (',
      "  <Modal visible presentationStyle={ios ? 'pageSheet' : undefined}>",
      '    <View style={styles.androidBackdrop}><View style={styles.handle} /></View>',
      '  </Modal>',
      ');',
      'const styles = StyleSheet.create({ androidBackdrop: { flex: 1 }, handle: { width: 36 } });',
    ].join('\n'),
    'features/demo/Renamed.tsx':
      "import { QuickActionsModal as Popup } from './x';\nexport const A = () => <Popup visible />;",
    'features/demo/Namespaced.tsx':
      "import * as RN from 'react-native';\nexport const A = () => <RN.Modal visible />;",
  });
  assert.equal(res.status, 1, res.stdout + res.stderr);
  assert.match(
    res.stdout,
    /FAIL \[bottom-sheet\] features\/demo\/FakeSheet\.tsx:1: <Modal> outside/,
  );
  assert.match(res.stdout, /FakeSheet\.tsx:3: fake bottom-sheet chrome "pageSheet"/);
  assert.match(res.stdout, /FakeSheet\.tsx:4: fake bottom-sheet chrome "androidBackdrop"/);
  assert.match(res.stdout, /FakeSheet\.tsx:7: decorative sheet handle "handle"/);
  assert.match(res.stdout, /Renamed\.tsx:1: <Modal> outside/);
  assert.match(res.stdout, /Namespaced\.tsx:2: <Modal> outside/);
});

test('an allowlisted <Modal> may not grow sheet chrome, and real sheets and comments pass', (t) => {
  const viewer =
    "import { Modal } from 'react-native';\nexport const V = () => <Modal visible />;\n";
  const clean = {
    'components/MediaViewer.tsx': viewer,
    'components/BottomSheet.tsx': `${viewer}const styles = { grabber: { width: 36 } };`,
    'features/demo/Sheet.tsx':
      "import { BottomSheet } from '../../components/BottomSheet';\n// Never a nested `<Modal>` or pageSheet.\nexport const S = () => <BottomSheet visible />;",
    'features/demo/Sheet.test.ts': "const stub = { Modal: () => null, style: 'pageSheet' };",
  };
  const ok = sheetCheck(t, clean);
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);

  const grown = sheetCheck(t, {
    ...clean,
    'components/MediaViewer.tsx': `${viewer}const styles = { sheetHandle: { width: 36 } };`,
  });
  assert.equal(grown.status, 1);
  assert.match(grown.stdout, /MediaViewer\.tsx:3: decorative sheet handle "sheetHandle"/);
});

test('strict mode blocks every way of reaching the React Native Alert', (t) => {
  const res = sheetCheck(t, {
    'features/demo/Named.tsx': "import { Alert, View } from 'react-native';\nAlert.alert('Hi');",
    'features/demo/Aliased.ts': "import {\n  View,\n  Alert as Dialog,\n} from 'react-native';",
    'features/demo/Namespace.ts': "import * as RN from 'react-native';\nRN.Alert.alert('Hi');",
    'features/demo/Required.ts': "const { Alert } = require('react-native');",
    'features/demo/Destructured.ts':
      "import * as RN from 'react-native';\nconst { Alert: Dialog } = RN;",
    'features/demo/Mocked.test.ts': "import { Alert } from 'react-native';",
    'features/demo/RequiredNamespace.js':
      "const RN = require('react-native');\nRN.Alert.alert('Hi');",
    'features/demo/Bracket.ts': "import * as RN from 'react-native';\nRN['Alert'].alert('Hi');",
    'features/demo/Generic.ts':
      "const id = <T>(value: T) => value;\nimport { Alert } from 'react-native';",
    'features/demo/Default.ts': "import RN from 'react-native';\nRN.Alert.alert('Hi');",
    'features/demo/Dynamic.ts':
      "export async function warn() {\n  const { Alert } = await import('react-native');\n}",
    'features/demo/DynamicNamespace.ts':
      "export async function warn() {\n  const RN = await import('react-native');\n  RN.Alert.alert('Hi');\n}",
  });
  assert.equal(res.status, 1, res.stdout + res.stderr);
  for (const at of [
    'Named.tsx:1',
    'Aliased.ts:3',
    'Namespace.ts:2',
    'Required.ts:1',
    'Destructured.ts:2',
    'Mocked.test.ts:1',
    'RequiredNamespace.js:2',
    'Bracket.ts:2',
    'Generic.ts:2',
    'Default.ts:2',
    'Dynamic.ts:2',
    'DynamicNamespace.ts:3',
  ]) {
    assert.match(res.stdout, new RegExp(`FAIL \\[native-alert\\] features/demo/${at}: `));
  }
});

test('the alert guard leaves other React Native imports, type imports and test stubs alone', (t) => {
  const res = sheetCheck(t, {
    'lib/sign-in.ts':
      "import * as reactNative from 'react-native';\nexport const os = reactNative.Platform.OS;",
    'lib/types.ts':
      "import type { AlertButton } from 'react-native';\nexport type B = AlertButton;",
    'lib/own.ts': "import { Alert } from './feedback';\nexport const blockedAlert = Alert;",
    'lib/stub.test.ts': 'const rn = { Alert: { alert: () => {} } };',
  });
  assert.equal(res.status, 0, res.stdout + res.stderr);
});
