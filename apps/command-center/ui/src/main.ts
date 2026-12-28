// Initialize the desktop connection before importing any gateway consumers.
import { installShellWorker } from './service-worker/register-shell-worker.js';
import { installHistoryShortcuts } from './utils/history-shortcuts.js';
import { browserSharedViewReceipt } from './utils/shared-view-link.js';
import { installStaleChunkReload } from './utils/stale-chunk-reload.js';
import { navigateHash, parseHashRoute } from './utils/url-state.js';
import { initializeDesktopConnection, isDesktopClient } from './desktop-connection.js';
import { openGatewayState } from './gateway-profiles.js';

installStaleChunkReload();

async function start(): Promise<void> {
  await initializeDesktopConnection();
  if (!isDesktopClient()) {
    const receipt = browserSharedViewReceipt();
    if (receipt.status === 'refused') throw new Error(receipt.message);
    if (receipt.status === 'accepted') navigateHash(receipt.route, 'replace');
    // A marked link opened into an existing SPA gets the same pre-import gate
    // as a new window, before any mounted consumer can follow its new identity.
    window.addEventListener(
      'hashchange',
      (event) => {
        if (browserSharedViewReceipt().status === 'ordinary') return;
        event.stopImmediatePropagation();
        location.reload();
      },
      { capture: true },
    );
  }
  openGatewayState();
  // Back from GitHub sign-in: take the one-use code out of the address before any route reads it.
  const gitHubReturn = location.hash.startsWith('#farmslot_github_') ? location.hash : '';
  if (gitHubReturn) navigateHash('#home', 'replace');
  const shell = import('./start.js');
  if (parseHashRoute(location.hash).route === 'fleet') {
    // Fetched beside the shell, so a Fleet link does not wait for the shell to ask for it.
    // Can fail offline or after a deploy: the shell then loads it itself and shows Retry.
    import('./components/fleet-map/fleet-canvas.js').catch((error: unknown) =>
      console.warn('[fleet] early load failed:', error),
    );
  }
  await shell;
  if (gitHubReturn)
    void (await import('./utils/github-account.js')).finishGitHubReturn(gitHubReturn);
  // The shell feeds this module the operator's overrides.
  const { liveShortcutBindings } = await import('./utils/keyboard-shortcuts-live.js');
  installHistoryShortcuts({ bindings: liveShortcutBindings });
  await installShellWorker();
}

void start().catch((error: unknown) => {
  const message = document.createElement('p');
  message.textContent = `Unable to open Command Center: ${error instanceof Error ? error.message : String(error)}`;
  document.body.replaceChildren(message);
  if (!isDesktopClient()) {
    const retry = document.createElement('button');
    retry.textContent = 'Try again';
    retry.addEventListener('click', () => location.reload());
    document.body.append(retry);
    const connection = document.createElement('a');
    connection.href = `${location.pathname}#doctor`;
    connection.target = '_blank';
    connection.rel = 'noopener';
    connection.textContent = 'Open Command Center connection';
    document.body.append(connection);
  }
  if (!isDesktopClient()) return;
  const settings = document.createElement('a');
  settings.href = '/settings';
  settings.textContent = 'Open connection settings';
  document.body.append(settings);
});
