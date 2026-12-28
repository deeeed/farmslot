import { validateConnection } from './connection.mjs';

/**
 * The connection and saved-gateway requests of the renderer. `host` owns the live connection and
 * the window; every handler checks its sender first.
 */
export function registerConnectionIpc(ipcMain, host) {
  const { store } = host;
  let lastSelection = Promise.resolve();

  /**
   * One change of the live connection at a time: a token refresh that arrives while a switch is
   * still being written must see the gateway that switch selects, not the one it leaves.
   */
  function exclusive(change) {
    const previous = lastSelection;
    lastSelection = (async () => {
      await Promise.allSettled([previous]);
      return change();
    })();
    return lastSelection;
  }

  /** Saves or holds the connection; false when it belongs to a gateway this app already left. */
  async function applyConnection(candidate, previous) {
    if (!candidate.pending && previous && candidate.url !== previous.url) {
      // The page of the gateway this app just left finished a token refresh. Keep the rotated
      // credential with that gateway, and stay on the current one.
      await store.updateInactive(candidate);
      return false;
    }
    if (candidate.pending && previous?.personSession && candidate.url === previous.url)
      throw new Error('Sign out this device before switching accounts.');
    host.setConnection(candidate.pending ? candidate : await store.save(candidate));
    return true;
  }

  async function connectionChanged(previousUrl) {
    const connection = host.getConnection();
    let reloaded = false;
    if (connection.pending) {
      // Keep the renderer alive so an in-progress password/pairing sign-in exchange can complete.
      await host.resetUi({ reload: false });
    } else if (connection.personSession === null || previousUrl !== connection.url) {
      reloaded = await host.resetUi({ reload: true });
    } else {
      host.refreshTray();
    }
    if (!reloaded) host.reloadForCsp();
    if (!connection.pending) host.checkUiUpdate();
  }

  const handlers = {
    'desktop:load-connection': () => host.getConnection(),
    'desktop:save-connection': async (value) => {
      const candidate = validateConnection(value);
      const { applied, previousUrl } = await exclusive(async () => {
        const previous = host.getConnection();
        return {
          applied: await applyConnection(candidate, previous),
          previousUrl: previous?.url ?? null,
        };
      });
      if (applied) await connectionChanged(previousUrl);
    },
    'desktop:list-profiles': () => {
      const saved = store.list();
      const current = host.getConnection();
      const active = saved.profiles.find(({ url }) => url === current?.url);
      return { ...saved, activeProfileId: active?.id ?? null };
    },
    'desktop:save-profile': (value) => store.add(value),
    'desktop:rename-profile': (id, name) => store.rename(id, name),
    'desktop:delete-profile': (id) =>
      exclusive(async () => {
        const profile = store.list().profiles.find((candidate) => candidate.id === id);
        if (profile && profile.url === host.getConnection()?.url)
          throw new Error('Switch to another gateway before removing this one.');
        await store.remove(id);
      }),
    'desktop:switch-profile': async (id) => {
      await exclusive(async () => host.setConnection(await store.activate(id)));
      // The caller loads a new document, so nothing of the previous gateway stays in memory.
      host.forgetRoute();
      await host.resetUi({ reload: false });
      host.checkUiUpdate();
    },
  };
  for (const [channel, handler] of Object.entries(handlers)) {
    ipcMain.handle(channel, (event, ...values) => {
      host.assertSender(event);
      return handler(...values);
    });
  }
}
