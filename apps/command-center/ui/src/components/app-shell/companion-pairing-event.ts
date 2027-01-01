/** Any panel may ask for the pairing dialog; the shell owns it and loads it on first use. */
export const PAIR_COMPANION_EVENT = 'farmslot-pair-companion';

export const requestCompanionPairing = (): void => {
  window.dispatchEvent(new Event(PAIR_COMPANION_EVENT));
};
