// A real release server and real, ad-hoc signed app bundles for the update tests.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export function tempDir(t) {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'farmslot-update-test-')));
  t.after(() => {
    execFileSync('/bin/chmod', ['-R', 'u+w', directory]);
    execFileSync('/bin/rm', ['-rf', directory]);
  });
  return directory;
}

export function sign(app) {
  execFileSync('/usr/bin/codesign', ['--force', '--deep', '--sign', '-', app], { stdio: 'pipe' });
}

export function makeApp(parent, version, { id = 'io.farmslot.test', minimumSystem = '13.0' } = {}) {
  const app = join(parent, 'Farmslot.app');
  mkdirSync(join(app, 'Contents/MacOS'), { recursive: true });
  mkdirSync(join(app, 'Contents/Resources'));
  cpSync('/usr/bin/true', join(app, 'Contents/MacOS/Farmslot'));
  writeFileSync(join(app, 'Contents/Resources/version.txt'), version);
  writeFileSync(
    join(app, 'Contents/Info.plist'),
    `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict>
<key>CFBundleExecutable</key><string>Farmslot</string>
<key>CFBundleIdentifier</key><string>${id}</string>
<key>LSMinimumSystemVersion</key><string>${minimumSystem}</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleShortVersionString</key><string>${version}</string>
</dict></plist>`,
  );
  sign(app);
  return app;
}

export const installedVersion = (app) =>
  readFileSync(join(app, 'Contents/Resources/version.txt'), 'utf8');

export function zipApp(app, zip) {
  execFileSync('/usr/bin/ditto', ['-c', '-k', '--keepParent', app, zip]);
  return readFileSync(zip);
}

export const sha256 = (data) => createHash('sha256').update(data).digest('hex');

/** Serve `routes` (path to a body, or to a request handler) on a loopback port. */
export async function serve(t, routes) {
  const requests = [];
  const server = createServer((req, res) => {
    requests.push(req.url);
    const route = routes[req.url];
    if (typeof route === 'function') route(req, res);
    else if (route === undefined) res.writeHead(404).end();
    else res.writeHead(200, { 'Content-Length': Buffer.byteLength(route) }).end(route);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  return { origin: `http://127.0.0.1:${server.address().port}`, requests, routes };
}

/** Serve a `desktop-v<version>` release whose zip is behind a redirect, as on GitHub. */
export async function serveRelease(t, { version, zip, checksums, arch = 'arm64' }) {
  const zipName = `Farmslot-${version}-${arch}.zip`;
  const base = `/deeeed/farmslot/releases/download/desktop-v${version}`;
  const server = await serve(t, {
    [`${base}/${zipName}`]: (_req, res) => res.writeHead(302, { Location: '/storage/zip' }).end(),
    [`${base}/SHA256SUMS`]: checksums ?? `${sha256(zip)}  ${zipName}\n`,
    '/storage/zip': zip,
  });
  const release = {
    tag_name: `desktop-v${version}`,
    html_url: `https://github.com/deeeed/farmslot/releases/tag/desktop-v${version}`,
    assets: [zipName, 'SHA256SUMS'].map((name) => ({
      name,
      browser_download_url: `${server.origin}${base}/${name}`,
    })),
  };
  server.routes['/releases'] = JSON.stringify([release]);
  return { ...server, release, zipPath: `${base}/${zipName}` };
}
