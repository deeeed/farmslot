/** The signed-in identity a personal list belongs to. */
export interface PersonalScope {
  /** Empty until a gateway identity is known; the device-wide copy is used then. */
  id: string;
  gatewayUrl: string;
  /** Start from the older device-wide copy while the identity has none of its own. */
  inherit: boolean;
}

export const NO_PERSONAL_SCOPE: PersonalScope = { id: '', gatewayUrl: '', inherit: true };

export function personalCopyKey(base: string, scope: PersonalScope): string {
  return scope.id ? `${base}:${scope.id}` : base;
}

export interface PersonalCopyStorage {
  getItem: (key: string) => Promise<string | null>;
  setItem: (key: string, value: string) => Promise<void>;
  removeItem: (key: string) => Promise<void>;
}

/** Whether this identity is the one that takes over the older device-wide copies on its gateway. */
async function claimsDeviceCopy(
  storage: PersonalCopyStorage,
  scope: PersonalScope,
): Promise<boolean> {
  if (!scope.inherit) return false;
  const key = `farmslot:personal-claim:${scope.gatewayUrl}`;
  const claimed = await storage.getItem(key);
  if (claimed === null) await storage.setItem(key, scope.id);
  return claimed === null || claimed === scope.id;
}

async function readPersonalCopy(
  storage: PersonalCopyStorage,
  base: string,
  scope: PersonalScope,
): Promise<string | null> {
  const own = await storage.getItem(personalCopyKey(base, scope));
  if (own !== null || !scope.id) return own;
  const shared = await storage.getItem(base);
  return shared !== null && (await claimsDeviceCopy(storage, scope)) ? shared : null;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** One personal list on this device, with a copy per identity: ordered writes, one read at a time. */
export class PersonalCopy {
  scope = NO_PERSONAL_SCOPE;
  private openings = 0;
  private reading: Promise<void> | null = null;
  private writes: Promise<void> = Promise.resolve();
  private unsaved = 0;

  constructor(
    private readonly storage: PersonalCopyStorage,
    private readonly key: string,
    private readonly name: string,
    /** Receives why the last save or read failed, or null after a save succeeds. */
    private readonly report: (error: string | null) => void,
  ) {}

  /** Switches to the copy of another identity; false when it is already the open one. */
  open(scope: PersonalScope): boolean {
    const switching = scope.id !== this.scope.id;
    this.scope = scope;
    if (switching) {
      this.openings += 1;
      this.reading = null;
    }
    return switching;
  }

  /** Nobody is signed in any more; a read still under way is dropped. */
  close(): void {
    this.open(NO_PERSONAL_SCOPE);
  }

  /** Shares one read between callers. A failed read is reported and leaves `load` uncalled. */
  read(load: (raw: string | null) => Promise<void>): Promise<void> {
    if (this.reading) return this.reading;
    const { scope, openings } = this;
    const reading = (async () => {
      try {
        // Edits made just before switching identity must be on disk before they are read back.
        if (this.unsaved > 0) await this.writes;
        const raw = await readPersonalCopy(this.storage, this.key, scope);
        if (openings === this.openings) await load(raw);
      } catch (error: unknown) {
        console.warn(`[personal-copy] failed to read ${this.name}:`, error);
        this.report(`Failed to read ${this.name}: ${errorMessage(error)}`);
      } finally {
        if (openings === this.openings) this.reading = null;
      }
    })();
    this.reading = reading;
    return reading;
  }

  /** Saves after every earlier save; null removes the copy. */
  write(payload: string | null): Promise<void> {
    const key = personalCopyKey(this.key, this.scope);
    this.unsaved += 1;
    this.writes = this.writes.then(async () => {
      try {
        if (payload === null) await this.storage.removeItem(key);
        else await this.storage.setItem(key, payload);
        this.report(null);
      } catch (error: unknown) {
        console.warn(`[personal-copy] failed to save ${this.name}:`, error);
        this.report(`Failed to save ${this.name}: ${errorMessage(error)}`);
      } finally {
        this.unsaved -= 1;
      }
    });
    return this.writes;
  }
}
