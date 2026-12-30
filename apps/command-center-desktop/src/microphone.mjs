const SETTINGS_URL = 'x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone';

/**
 * Voice dictation in a trusted window. The page's permission is decided by `allowsPermission`; this
 * adds what macOS decides, which alone is asked for and shown to the user.
 */
export function createMicrophone({
  systemPreferences,
  shell,
  reportError,
  platform = process.platform,
}) {
  return {
    /** Resolves to whether Farmslot may record. macOS shows its question only the first time. */
    async request() {
      if (platform !== 'darwin') return true;
      return systemPreferences.askForMediaAccess('microphone');
    },
    /** `not-determined`, `granted`, `denied` or `restricted`. */
    access: () =>
      platform === 'darwin' ? systemPreferences.getMediaAccessStatus('microphone') : 'granted',
    openSettings: () => shell.openExternal(SETTINGS_URL),
    /** Answers the permission requests of a page: `allows` decides, then macOS for the microphone. */
    guard(session, allows) {
      session.setPermissionRequestHandler((contents, permission, callback, details) => {
        const allowed = allows(contents, permission, details);
        if (!allowed || permission !== 'media') return callback(allowed);
        this.request().then(callback, (error) => {
          callback(false);
          reportError('Microphone access failed', error);
        });
      });
      session.setPermissionCheckHandler((contents, permission, _origin, details) =>
        allows(contents, permission, details),
      );
    },
    registerIpc(ipcMain, assertTrusted) {
      ipcMain.handle('desktop:microphone-access', (event) => {
        assertTrusted(event);
        return this.access();
      });
      ipcMain.handle('desktop:open-microphone-settings', async (event) => {
        assertTrusted(event);
        await this.openSettings();
      });
    },
  };
}
