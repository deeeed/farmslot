// One 60 FPS focus stream per tab (ADR-081 locked decision 2): the newest claim wins and the
// previous owner drops to the grid tier without losing its picture.
import type { ReactiveController, ReactiveControllerHost } from 'lit';

let owner: FocusStreamController | null = null;
const controllers = new Set<FocusStreamController>();

function grant(next: FocusStreamController): void {
  const previous = owner;
  owner = next;
  previous?.host.requestUpdate();
  next.host.requestUpdate();
}

export class FocusStreamController implements ReactiveController {
  private wanted = false;

  constructor(readonly host: ReactiveControllerHost) {
    host.addController(this);
  }

  get granted(): boolean {
    return owner === this;
  }

  want(wanted: boolean): void {
    if (wanted === this.wanted) return;
    this.wanted = wanted;
    if (wanted) grant(this);
    else this.drop();
  }

  hostConnected(): void {
    controllers.add(this);
    if (this.wanted) grant(this);
  }

  hostDisconnected(): void {
    controllers.delete(this);
    this.drop();
  }

  private drop(): void {
    if (owner !== this) return;
    owner = null;
    const next = [...controllers].reverse().find((controller) => controller.wanted);
    if (next) grant(next);
  }
}
