// Probe apps for scripts/runner-validation/device-input-canary.mjs (ADR-081 Phase 2). Each fills
// the screen and reports the touches, keys and layout the OS delivered to it, one line each.

import { execFile, spawn } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';

export const APP = 'net.siteed.farmslot.inputprobe';
const exec = promisify(execFile);
export const run = async (file, argv, timeout = 60_000) =>
  (await exec(file, argv, { timeout, maxBuffer: 64 * 1024 * 1024 })).stdout;

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Every process the canary has to kill on the way out. */
export const children = [];

/** Parsed `<kind> <words…>` lines of a probe app, in arrival order. */
export class ProbeLog {
  lines = [];

  constructor(command, argv) {
    const child = spawn(command, argv, { stdio: ['ignore', 'pipe', 'ignore'] });
    children.push(child);
    createInterface({ input: child.stdout }).on('line', (line) => {
      const [kind, ...words] = line.trim().split(/\s+/);
      this.lines.push({ kind, words });
    });
  }

  async next(from, matches, timeoutMs = 3_000) {
    for (const deadline = performance.now() + timeoutMs; performance.now() < deadline; ) {
      const found = this.lines.slice(from).find(matches);
      if (found) return found;
      await sleep(4);
    }
    return null;
  }

  /** The size of the last layout, once it has the wanted orientation. */
  async layout(landscape) {
    for (const deadline = performance.now() + 15_000; performance.now() < deadline; ) {
      const [width, height] = this.lines.findLast((l) => l.kind === 'layout')?.words ?? [];
      if (width && Number(width) > Number(height) === landscape) {
        return { width: Number(width), height: Number(height) };
      }
      await sleep(10);
    }
    throw new Error(`the probe app never became ${landscape ? 'landscape' : 'portrait'}`);
  }
}

const IOS_PROBE = `
import UIKit
func emit(_ s: String) { print(s); fflush(stdout) }
final class V: UIView {
  func report(_ phase: String, _ touches: Set<UITouch>) {
    for t in touches { let p = t.location(in: nil); emit("touch \\(phase) \\(p.x) \\(p.y)") }
  }
  override func touchesBegan(_ t: Set<UITouch>, with e: UIEvent?) { report("down", t) }
  override func touchesMoved(_ t: Set<UITouch>, with e: UIEvent?) { report("move", t) }
  override func touchesEnded(_ t: Set<UITouch>, with e: UIEvent?) { report("up", t) }
  override func touchesCancelled(_ t: Set<UITouch>, with e: UIEvent?) { report("cancel", t) }
  override func layoutSubviews() { super.layoutSubviews(); emit("layout \\(bounds.width) \\(bounds.height)") }
}
final class C: UIViewController {
  override func loadView() { view = V(); view.backgroundColor = .white }
  override var supportedInterfaceOrientations: UIInterfaceOrientationMask { .all }
  override var canBecomeFirstResponder: Bool { true }
  override func viewDidAppear(_ a: Bool) { super.viewDidAppear(a); becomeFirstResponder() }
  override func pressesBegan(_ p: Set<UIPress>, with e: UIPressesEvent?) {
    for k in p { if let c = k.key?.characters.unicodeScalars.first { emit("key \\(c.value)") } }
  }
}
final class S: UIResponder, UIWindowSceneDelegate {
  var window: UIWindow?
  func scene(_ s: UIScene, willConnectTo: UISceneSession, options: UIScene.ConnectionOptions) {
    window = UIWindow(windowScene: s as! UIWindowScene)
    window!.rootViewController = C(); window!.makeKeyAndVisible()
  }
}
@main final class A: UIResponder, UIApplicationDelegate {
  func application(_ a: UIApplication, configurationForConnecting s: UISceneSession, options: UIScene.ConnectionOptions) -> UISceneConfiguration {
    let c = UISceneConfiguration(name: nil, sessionRole: s.role); c.delegateClass = S.self; return c
  }
}`;

export async function buildIosProbe(work) {
  const app = join(work, 'Probe.app');
  mkdirSync(app);
  const orientation = (names) => names.map((n) => `UIInterfaceOrientation${n}`);
  const plist = {
    CFBundleIdentifier: APP,
    CFBundleExecutable: 'Probe',
    CFBundlePackageType: 'APPL',
    CFBundleVersion: '1',
    CFBundleShortVersionString: '1.0',
    MinimumOSVersion: '17.0',
    UILaunchScreen: {},
    UIApplicationSceneManifest: { UIApplicationSupportsMultipleScenes: false },
    UISupportedInterfaceOrientations: orientation(['Portrait', 'LandscapeLeft', 'LandscapeRight']),
  };
  writeFileSync(join(app, 'Info.plist'), JSON.stringify(plist));
  await run('plutil', ['-convert', 'xml1', join(app, 'Info.plist')]);
  writeFileSync(join(work, 'Probe.swift'), IOS_PROBE);
  const target = `${process.arch === 'arm64' ? 'arm64' : 'x86_64'}-apple-ios17.0-simulator`;
  const swiftc = ['-sdk', 'iphonesimulator', 'swiftc', '-parse-as-library', '-target', target];
  await run('xcrun', [...swiftc, join(work, 'Probe.swift'), '-o', join(app, 'Probe')], 120_000);
  await run('codesign', ['-s', '-', '-f', app]);
  return app;
}

/** A window named like the simulator but owned by another app: the real helper cannot crop it. */
const DECOY_WINDOW = `
import AppKit
let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let w = NSWindow(contentRect: NSRect(x: 60, y: 60, width: 300, height: 600), styleMask: [.titled], backing: .buffered, defer: false)
w.title = CommandLine.arguments[1]
w.orderFrontRegardless()
app.run()`;

export async function buildDecoyWindow(work) {
  writeFileSync(join(work, 'decoy.swift'), DECOY_WINDOW);
  // The helper matches windows by application name, which here is the executable's.
  await run('swiftc', [join(work, 'decoy.swift'), '-o', join(work, 'Simulator')], 120_000);
  return join(work, 'Simulator');
}

const ANDROID_PROBE = `package ${APP};
import android.app.Activity; import android.graphics.Color; import android.os.Bundle; import android.util.Log; import android.view.*;
public class P extends Activity {
  static void emit(String s) { Log.i("FsInputProbe", s); }
  boolean on = false;
  public void onCreate(Bundle b) {
    super.onCreate(b);
    WindowManager.LayoutParams lp = getWindow().getAttributes();
    lp.layoutInDisplayCutoutMode = WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_ALWAYS;
    getWindow().setAttributes(lp);
    getWindow().setDecorFitsSystemWindows(false);
    View v = new View(this) {
      protected void onLayout(boolean c, int l, int t, int r, int bt) { emit("layout " + (r - l) + " " + (bt - t)); }
      public boolean onTouchEvent(MotionEvent e) {
        int i = e.getActionIndex();
        String p = new String[] {"down", "up", "move", "cancel", "outside", "down", "up"}[e.getActionMasked()];
        emit("touch " + p + " " + e.getPointerId(i) + " " + e.getRawX(i) + " " + e.getRawY(i));
        if (e.getActionMasked() == MotionEvent.ACTION_DOWN) { on = !on; setBackgroundColor(on ? Color.BLACK : Color.WHITE); }
        return true;
      }
      public boolean onGenericMotionEvent(MotionEvent e) { if (e.getAction() == MotionEvent.ACTION_SCROLL) emit("scroll " + e.getAxisValue(MotionEvent.AXIS_VSCROLL)); return true; }
    };
    v.setBackgroundColor(Color.WHITE);
    setContentView(v);
    getWindow().getInsetsController().hide(WindowInsets.Type.systemBars());
  }
  public boolean dispatchKeyEvent(KeyEvent e) { if (e.getAction() == KeyEvent.ACTION_DOWN) emit("key " + e.getUnicodeChar()); return super.dispatchKeyEvent(e); }
}`;
const ANDROID_MANIFEST = `<manifest xmlns:android="http://schemas.android.com/apk/res/android" package="${APP}" android:versionCode="1" android:versionName="1">
<uses-sdk android:minSdkVersion="30" android:targetSdkVersion="35"/>
<application android:label="FsInputProbe" android:theme="@android:style/Theme.Material.Light.NoActionBar">
<activity android:name=".P" android:exported="true" android:configChanges="orientation|screenSize|screenLayout|smallestScreenSize|keyboardHidden"/>
</application></manifest>`;

export async function buildAndroidProbe(work) {
  const sdk = process.env.ANDROID_HOME ?? join(homedir(), 'Library', 'Android', 'sdk');
  const latest = (dir) => {
    const numeric = new Intl.Collator('en', { numeric: true });
    const found = readdirSync(join(sdk, dir)).filter((name) => !name.startsWith('.'));
    return join(sdk, dir, found.sort(numeric.compare).at(-1));
  };
  const tools = latest('build-tools');
  const jar = join(latest('platforms'), 'android.jar');
  const dir = join(work, 'apk');
  mkdirSync(dir);
  const at = (name) => join(dir, name);
  writeFileSync(at('P.java'), ANDROID_PROBE);
  writeFileSync(at('AndroidManifest.xml'), ANDROID_MANIFEST);
  await run('javac', ['-nowarn', '--release', '11', '-cp', jar, '-d', at('out'), at('P.java')]);
  const classDir = join(dir, 'out', ...APP.split('.'));
  const classes = readdirSync(classDir).map((name) => join(classDir, name));
  await run(join(tools, 'd8'), ['--lib', jar, '--min-api', '30', '--output', dir, ...classes]);
  const link = ['link', '-o', at('u.apk'), '-I', jar, '--manifest', at('AndroidManifest.xml')];
  await run(join(tools, 'aapt2'), link);
  await run('zip', ['-q', '-j', at('u.apk'), at('classes.dex')]);
  await run(join(tools, 'zipalign'), ['-f', '4', at('u.apk'), at('probe.apk')]);
  const key = ['-keystore', at('k.jks'), '-storepass', 'canary', '-alias', 'k'];
  const keygen = ['-genkeypair', ...key, '-keyalg', 'RSA', '-dname', 'CN=canary', '-validity', '2'];
  await run('keytool', keygen);
  const sign = ['sign', '--ks', at('k.jks'), '--ks-pass', 'pass:canary', at('probe.apk')];
  await run(join(tools, 'apksigner'), sign);
  return at('probe.apk');
}

/** The real node stream, recorded as a v2 consumer sees it. */
export class AndroidStream {
  frames = [];

  constructor(serial, node) {
    this.node = node;
    this.config = {
      slotId: 'canary-android',
      platform: 'android',
      androidSerial: serial,
      protocolVersion: 2,
      tier: 'focus',
    };
  }

  async start() {
    const send = (bytes) => {
      const { captureGen, geomGen, width, height, keyFrame, payload } =
        this.node.decodeNodeFrameV2(bytes);
      const atMs = performance.now();
      this.frames.push({ captureGen, geomGen, width, height, keyFrame, payload, atMs });
    };
    await this.node.startCapture(this.config, { send, bufferedAmount: () => 0 });
  }

  async next(from, matches, timeoutMs = 15_000) {
    for (const deadline = performance.now() + timeoutMs; performance.now() < deadline; ) {
      const found = this.frames.slice(from).find(matches);
      if (found) return found;
      await sleep(2);
    }
    return null;
  }

  send(event, overrides = {}) {
    const { captureGen, geomGen } = this.frames.at(-1);
    return this.node.handleDeviceRpc('device.interactive.input', {
      controlId: 'canary-android',
      captureGeneration: captureGen,
      geometryGeneration: geomGen,
      event,
      ...overrides,
    });
  }

  touch(phase, u, v, overrides) {
    return this.send({ type: 'touch', phase, pointerId: 0, u, v }, overrides);
  }
}

/** Mean luma of every access unit, decoded by ffmpeg: one value per frame, in order. */
export async function frameLuma(work, frames) {
  const file = join(work, 'taps.h264');
  writeFileSync(file, Buffer.concat(frames.map((f) => f.payload)));
  const raw = join(work, 'taps.gray');
  const scale = ['-vf', 'scale=1:1:flags=area,format=gray', '-fps_mode', 'passthrough'];
  await run('ffmpeg', ['-v', 'error', '-i', file, ...scale, '-f', 'rawvideo', raw]);
  return readFileSync(raw);
}
