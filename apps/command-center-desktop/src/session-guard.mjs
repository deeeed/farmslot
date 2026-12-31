// What one window's browser session allows: page headers, permissions and downloads.
import { allowsPermission, isUiPage, linkAction } from './security.mjs';

/**
 * Returns the release. Electron gives every window of a partition the same session, so a listener
 * left behind by a closed window would refuse the downloads of the next one.
 */
export function guardSession(
  session,
  {
    origin,
    developmentUrl,
    microphone,
    reportError,
    getWindow,
    getConnection,
    contentSecurityPolicy,
  },
) {
  // The bundled UI gets its policy from our own server; a development server needs it added.
  session.webRequest.onHeadersReceived((details, callback) => {
    if (
      details.resourceType !== 'mainFrame' ||
      !developmentUrl() ||
      !isUiPage(details.url, origin, developmentUrl())
    ) {
      callback({});
      return;
    }
    const headers = { ...details.responseHeaders };
    for (const key of Object.keys(headers)) {
      if (key.toLowerCase() === 'content-security-policy') delete headers[key];
    }
    headers['Content-Security-Policy'] = [contentSecurityPolicy()];
    callback({ responseHeaders: headers });
  });
  microphone.guard(session, (page, permission, details) =>
    allowsPermission(getWindow(), page, permission, details, origin, developmentUrl()),
  );
  const onDownload = (event, item, page) => {
    const action = linkAction(item.getURL(), origin, getConnection(), developmentUrl());
    if (page !== getWindow()?.webContents || action !== 'download') {
      event.preventDefault();
      return;
    }
    item.once('done', (_event, state) => {
      if (state === 'interrupted')
        reportError('Download failed', new Error('The download was interrupted. Try again.'));
    });
    // Electron's native Save dialog lets the user choose the destination.
  };
  session.on('will-download', onDownload);
  return () => session.off('will-download', onDownload);
}
