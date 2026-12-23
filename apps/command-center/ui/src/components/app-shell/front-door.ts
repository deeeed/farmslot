// The few lines of the front door that load with the shell; its panels load on first use.
import type { FrontDoorSurface } from '../../utils/keyboard-shortcuts-registry.js';

/** Opens the Command Bar, one of its modes, the Quick Shell (on `node`) or Fleet Health. */
export function openFrontDoor(surface: FrontDoorSurface, node = ''): void {
  if (surface === 'fleet') {
    closeCommandBar();
    void import('../front-door/front-door-controls.js').then(() =>
      document.querySelector('front-door-controls')?.toggleFleet(),
    );
    return;
  }
  void import('../front-door/front-door-layer.js').then(() =>
    document.querySelector('front-door-layer')?.open(surface, node),
  );
}

/** Whether the Command Bar is over the page. On Home it is part of the page and never is. */
export function isCommandBarOpen(): boolean {
  return document.querySelector('front-door-layer')?.barOpen === true;
}

export function closeCommandBar(): void {
  if (isCommandBarOpen()) document.querySelector('front-door-layer')?.closeBar();
}
