import { isDesktopClient } from '../desktop-connection.js';

/** `on` also registers in an automated browser; `off` removes the worker and its caches. */
export const SHELL_WORKER_KEY = 'farmslot.cc.shellWorker';
const CACHE_PREFIX = 'farmslot-shell:';

/** What Vite writes in place of `import.meta.env`. */
interface BuildMeta extends ImportMeta {
  env: { PROD: boolean; BASE_URL: string };
}

export interface ShellWorkerEnvironment {
  production: boolean;
  supported: boolean;
  secure: boolean;
  desktop: boolean;
  protocol: string;
  userAgent: string;
  webdriver: boolean;
  setting: string | null;
}

export type ShellWorkerDecision = 'register' | 'remove' | 'skip';

/** Only a built app in an ordinary browser gets the worker. */
export function decideShellWorker(env: ShellWorkerEnvironment): ShellWorkerDecision {
  if (!env.supported || !env.secure || !/^https?:$/.test(env.protocol)) return 'skip';
  if (env.desktop || /\bElectron\//.test(env.userAgent)) return 'skip';
  if (env.setting === 'off') return 'remove';
  if (!env.production) return 'skip';
  if (env.setting === 'on') return 'register';
  return env.webdriver || /\bHeadlessChrome\//.test(env.userAgent) ? 'skip' : 'register';
}

function readSetting(): string | null {
  try {
    return localStorage.getItem(SHELL_WORKER_KEY);
  } catch {
    // Storage is blocked: the default applies.
    return null;
  }
}

async function removeShellWorker(scope: string): Promise<void> {
  const registration = await navigator.serviceWorker.getRegistration(scope);
  if (registration?.scope === scope) await registration.unregister();
  const own = `${CACHE_PREFIX}${new URL(scope).pathname}:`;
  const names = (await caches.keys()).filter((name) => name.startsWith(own));
  await Promise.all(names.map((name) => caches.delete(name)));
}

/** Never throws: the app runs the same without the worker. */
export async function installShellWorker(): Promise<void> {
  const supported = 'serviceWorker' in navigator;
  const decision = decideShellWorker({
    production: (import.meta as BuildMeta).env.PROD,
    supported,
    secure: window.isSecureContext,
    desktop: isDesktopClient(),
    protocol: location.protocol,
    userAgent: navigator.userAgent,
    webdriver: navigator.webdriver,
    setting: readSetting(),
  });
  if (decision === 'skip') return;
  const scope = new URL((import.meta as BuildMeta).env.BASE_URL, location.href).href;
  try {
    if (decision === 'remove') await removeShellWorker(scope);
    else
      await navigator.serviceWorker.register(new URL('sw.js', scope), {
        scope,
        updateViaCache: 'none',
      });
  } catch (error) {
    // Private windows and some proxies refuse workers; pages then load from the network as before.
    console.warn('[shell-worker] not installed:', error);
  }
}
