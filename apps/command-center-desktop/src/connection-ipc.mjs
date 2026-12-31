import { validateConnection } from './connection.mjs';

/** Runs one change at a time, also after a failed one. */
function createQueue() {
  let last = Promise.resolve();
  return (change) => {
    const previous = last;
    last = (async () => {
      await Promise.allSettled([previous]);
      return change();
    })();
    return last;
  };
}

async function connectionChanged(window, previousUrl) {
  const connection = window.getConnection();
  let reloaded = false;
  if (connection.pending) {
    // Keep the renderer alive so an in-progress password/pairing sign-in exchange can complete.
    await window.resetUi({ reload: false });
  } else if (connection.personSession === null || previousUrl !== connection.url) {
    reloaded = await window.resetUi({ reload: true });
  } else {
    window.refreshTray();
  }
  if (!reloaded) window.reloadForCsp();
  if (!connection.pending) window.checkUiUpdate();
}

/**
 * Which gateway each window is on. Every window has a connection of its own, and a gateway is open
 * in one window at most: two pages refreshing one device session would sign each other out.
 *
 * `windows()` lists the open windows. The primary one also decides which gateway the next launch
 * opens; the others never change that.
 */
export function createConnections({ store, windows, createWindow, onProfilesChanged }) {
  /**
   * One change of any live connection at a time: a token refresh that arrives while a switch is
   * still being written must see the gateway that switch selects, not the one it leaves.
   */
  const exclusive = createQueue();

  const holderOf = (url, except) =>
    windows().find((window) => window !== except && window.getConnection()?.url === url);

  function refuseOpenElsewhere(window, url) {
    const holder = holderOf(url, window);
    if (!holder) return;
    holder.show();
    throw new Error('That gateway is already open in another window.');
  }

  /**
   * The page of a gateway this window just left finished a token refresh. Keep the rotated
   * credential with that gateway, and stay on the current one.
   */
  async function keepLateRefresh(candidate) {
    const holder = holderOf(candidate.url);
    const session = holder?.getConnection().personSession?.session.id;
    // The window that has the gateway now signed in again: its credential is the newer one.
    if (holder && session !== candidate.personSession?.session.id) return;
    await store.updateInactive(candidate);
    holder?.setConnection(candidate);
  }

  /** Saves or holds the connection; false when it belongs to a gateway this window already left. */
  async function applyConnection(window, candidate, previous) {
    if (!candidate.pending && previous && candidate.url !== previous.url) {
      await keepLateRefresh(candidate);
      return false;
    }
    if (candidate.pending && previous?.personSession && candidate.url === previous.url)
      throw new Error('Sign out this device before switching accounts.');
    refuseOpenElsewhere(window, candidate.url);
    window.setConnection(
      candidate.pending ? candidate : await store.save(candidate, { activate: window.primary }),
    );
    return true;
  }

  return {
    async save(window, value) {
      const candidate = validateConnection(value);
      const { applied, previousUrl } = await exclusive(async () => {
        const previous = window.getConnection();
        return {
          applied: await applyConnection(window, candidate, previous),
          previousUrl: previous?.url ?? null,
        };
      });
      if (!applied) return;
      onProfilesChanged();
      await connectionChanged(window, previousUrl);
    },
    /** Names and addresses, the gateway of `window`, and those open in the other windows. */
    list(window) {
      const { profiles } = store.list();
      const current = window?.getConnection()?.url;
      return {
        profiles,
        activeProfileId: profiles.find(({ url }) => url === current)?.id ?? null,
        openProfileIds: profiles.filter(({ url }) => holderOf(url, window)).map(({ id }) => id),
      };
    },
    async add(value) {
      const id = await store.add(value);
      onProfilesChanged();
      return id;
    },
    async rename(id, name) {
      await store.rename(id, name);
      onProfilesChanged();
    },
    async remove(id) {
      await exclusive(async () => {
        const profile = store.list().profiles.find((candidate) => candidate.id === id);
        if (profile && holderOf(profile.url))
          throw new Error('Switch to another gateway before removing this one.');
        await store.remove(id);
      });
      onProfilesChanged();
    },
    async switchTo(window, id) {
      await exclusive(async () => {
        const connection = store.get(id);
        refuseOpenElsewhere(window, connection.url);
        window.setConnection(window.primary ? await store.activate(id) : connection);
      });
      // The caller loads a new document, so nothing of the previous gateway stays in memory.
      window.forgetRoute();
      await window.resetUi({ reload: false });
      onProfilesChanged();
      window.checkUiUpdate();
    },
    /** Opens the gateway in a window of its own, or shows the window that already has it. */
    async open(id) {
      // The gateway is taken once the window exists; loading its page must not block other changes.
      const { holder, created } = await exclusive(async () => {
        const connection = store.get(id);
        const existing = holderOf(connection.url);
        return existing ? { holder: existing } : { created: await createWindow(connection) };
      });
      await (holder ? holder.show() : created.start());
    },
  };
}

/** The connection and saved-gateway requests of a page; `windowOf` refuses an untrusted sender. */
export function registerConnectionIpc(ipcMain, connections, windowOf) {
  const handlers = {
    'desktop:load-connection': (window) => window.getConnection(),
    'desktop:save-connection': (window, value) => connections.save(window, value),
    'desktop:list-profiles': (window) => connections.list(window),
    'desktop:save-profile': (_window, value) => connections.add(value),
    'desktop:rename-profile': (_window, id, name) => connections.rename(id, name),
    'desktop:delete-profile': (_window, id) => connections.remove(id),
    'desktop:switch-profile': (window, id) => connections.switchTo(window, id),
    'desktop:open-profile-window': (_window, id) => connections.open(id),
  };
  for (const [channel, handler] of Object.entries(handlers)) {
    ipcMain.handle(channel, (event, ...values) => handler(windowOf(event), ...values));
  }
}
