import type { ReactiveController, ReactiveControllerHost } from 'lit';

import { type CopilotStatusResult, type LeadMode, Methods } from '@farmslot/protocol';
import { resourceQuery } from '@farmslot/protocol/client-cache';

import { getFeatureFlags } from '../../utils/feature-flags.js';
import {
  readOperatorPrefs,
  saveOperatorPrefs,
  subscribeOperatorPrefs,
} from '../../utils/operator-prefs.js';
import { ResourceQueryController } from '../shared/resource-query-controller.js';

import { type LeadSessions, type LeadView, leadView } from './lead-mode-model.js';

/**
 * The signed-in person's Lead Mode, kept current with their other tabs and devices. It reads
 * whether the Co-Pilot is awake and never starts it.
 */
export class LeadModeController implements ReactiveController {
  private stop?: () => void;
  private readonly copilot: ResourceQueryController<CopilotStatusResult>;

  constructor(private readonly host: ReactiveControllerHost) {
    host.addController(this);
    this.copilot = new ResourceQueryController(host);
  }

  get lead(): LeadMode {
    return readOperatorPrefs()['lead.mode'];
  }

  /** The Co-Pilot is running, so a message wakes nothing. */
  get awake(): boolean {
    const session = this.copilot.state.data?.session;
    return Boolean(session?.nativeSession) && session?.status === 'running';
  }

  view(sessions: LeadSessions): LeadView {
    return leadView(this.lead, sessions, this.awake);
  }

  save(lead: LeadMode): Promise<void> {
    return saveOperatorPrefs({ 'lead.mode': lead });
  }

  hostConnected(): void {
    this.copilot.setQuery(
      getFeatureFlags().copilot ? resourceQuery(Methods.COPILOT_STATUS, {}) : undefined,
    );
    this.stop = subscribeOperatorPrefs(() => this.host.requestUpdate());
  }

  hostDisconnected(): void {
    this.stop?.();
    this.stop = undefined;
  }
}
