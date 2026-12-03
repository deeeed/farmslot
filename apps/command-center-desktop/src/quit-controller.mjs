export function createQuitController({
  isReady = () => true,
  confirmQuit,
  cleanup,
  exit,
  reportError = () => {},
} = {}) {
  if (typeof confirmQuit !== 'function') {
    throw new TypeError('createQuitController requires a confirmQuit function.');
  }
  if (typeof cleanup !== 'function') {
    throw new TypeError('createQuitController requires a cleanup function.');
  }
  if (typeof exit !== 'function') {
    throw new TypeError('createQuitController requires an exit function.');
  }

  let quitting = false;
  let confirmationInFlight = null;
  let shutdownInFlight = null;

  function beginExit(code = 0, { interactive = false } = {}) {
    if (shutdownInFlight) return shutdownInFlight;
    quitting = true;
    shutdownInFlight = (async () => {
      try {
        await cleanup({ interactive });
      } catch (error) {
        try {
          reportError('Could not stop Farmslot', error, { interactive });
        } finally {
          exit(1);
        }
        return;
      }
      exit(code);
    })();
    return shutdownInFlight;
  }

  function requestConfirmedQuit() {
    if (quitting) {
      return shutdownInFlight.then(() => true);
    }
    if (!isReady()) {
      return beginExit(0, { interactive: true }).then(() => true);
    }
    if (confirmationInFlight) {
      return confirmationInFlight;
    }

    confirmationInFlight = (async () => {
      let confirmed = false;
      try {
        confirmed = Boolean(await confirmQuit());
      } catch (error) {
        if (!quitting) {
          reportError('Could not confirm quit', error, { interactive: true });
        }
        return false;
      } finally {
        confirmationInFlight = null;
      }

      if (quitting) {
        await shutdownInFlight;
        return true;
      }
      if (!confirmed) {
        return false;
      }
      await beginExit(0, { interactive: true });
      return true;
    })();

    return confirmationInFlight;
  }

  function handleBeforeQuit(event) {
    // Startup failure and redundant second instances exit natively before the server starts.
    if (!quitting && !isReady()) {
      return null;
    }
    event?.preventDefault?.();
    return beginExit(0, { interactive: false });
  }

  function handleSignal() {
    return beginExit(0, { interactive: false });
  }

  return {
    isQuitting: () => quitting,
    requestConfirmedQuit,
    handleBeforeQuit,
    handleSignal,
    cleanupAndExit: beginExit,
  };
}
