import type { ReactiveController, ReactiveControllerHost } from 'lit';

import { type CopilotStatusResult, type LeadMode, Methods } from '@farmslot/protocol';
import { resourceQuery } from '@farmslot/protocol/client-cache';

import { getFeatureFlags } from '../../utils/feature-flags.js';
import {
  operatorPrefs,
  operatorPrefsSyncError,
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

  /**
   * The saved Lead Mode, for a message about to go there. A new browser shows the default until the
   * gateway's answer arrives, and nothing may be sent, or woken, on that guess.
   */
  async confirmed(): Promise<LeadMode> {
    const shown = JSON.stringify(this.lead);
    await operatorPrefs.sync();
    if (operatorPrefsSyncError()) await operatorPrefs.hydrate();
    const { lead } = this;
    if (JSON.stringify(lead) !== shown)
      throw new Error('Lead Mode was still loading. Check who gets the message, then send it.');
    return lead;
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
