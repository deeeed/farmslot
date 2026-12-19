import { html, LitElement, nothing } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';
import { keyed } from 'lit/directives/keyed.js';

import { Methods, type NativeSessionCatalogResult, type SlotStatus } from '@farmslot/protocol';
import { nativeObservationQuery } from '@farmslot/protocol/client-cache';

import '../chat/native-profiles.js';

import { getResourceNativeOwnerId, subscribeResourceCache } from '../../resource-cache.js';
import { colors, fonts, radii } from '../../styles/theme-tokens.js';
import { resolveLocalGatewayMachine } from '../../utils/local-gateway-machine.js';
import { runnerLabel } from '../../utils/runner-options.js';
import { ResourceQueryController } from '../shared/resource-query-controller.js';

import { configText } from './config-contrast.js';

export interface ConfigMachineProfileTarget {
  executionNodeId: string;
  runners: readonly string[];
}

export function resolveConfigMachineProfileTarget(
  catalog: NativeSessionCatalogResult | undefined,
  machine: string,
  fleetSlots: readonly Pick<SlotStatus, 'slot' | 'machine' | 'health'>[],
): ConfigMachineProfileTarget | null {
  if (!catalog || !machine) return null;
  const machineSlotIds = new Set(
    fleetSlots.filter((slot) => slot.machine === machine).map((slot) => slot.slot),
  );
  const localMachine = resolveLocalGatewayMachine(fleetSlots);
  const matchingContext = catalog.contexts.find((context) => {
    if (!context.supportsProfiles) return false;
    const nodeId = context.executionNodeId ?? 'local';
    if (nodeId === machine) return true;
    if (context.slotId && machineSlotIds.has(context.slotId)) return true;
    return localMachine === machine && nodeId === 'local';
  });
  if (!matchingContext) return null;
  const executionNodeId = matchingContext.executionNodeId ?? 'local';
  const runners = [...new Set(catalog.runners.map((entry) => entry.runner))];
  return {
    executionNodeId,
    runners: runners.length > 0 ? runners : ['claude', 'codex'],
  };
}

@customElement('config-native-profiles-section')
export class ConfigNativeProfilesSection extends LitElement {
  @property() machine = '';
  @property({ attribute: false }) fleetSlots: readonly SlotStatus[] = [];
  @state() private _activeProvider = '';
  private _catalogOwnerId?: string;
  private _catalogBound = false;
  private _unsubResource?: () => void;

  private readonly _catalogQuery = new ResourceQueryController<NativeSessionCatalogResult>(this);

  protected override createRenderRoot() {
    return this;
  }

  private _syncCatalogQuery(): void {
    const owner = getResourceNativeOwnerId();
    if (this._catalogBound && owner === this._catalogOwnerId) return;
    this._catalogBound = true;
    this._catalogOwnerId = owner;
    this._catalogQuery.setQuery(
      owner
        ? nativeObservationQuery<NativeSessionCatalogResult>(
            Methods.NATIVE_SESSION_CATALOG,
            {},
            owner,
          )
        : undefined,
    );
  }

  override connectedCallback(): void {
    super.connectedCallback();
    this._syncCatalogQuery();
    this._unsubResource = subscribeResourceCache(() => this._syncCatalogQuery());
  }

  override disconnectedCallback(): void {
    super.disconnectedCallback();
    this._unsubResource?.();
    this._unsubResource = undefined;
  }

  override render() {
    const catalog =
      this._catalogOwnerId === getResourceNativeOwnerId() && this._catalogQuery.belongsToWorkspace
        ? this._catalogQuery.state.data
        : undefined;
    const target = resolveConfigMachineProfileTarget(catalog, this.machine, this.fleetSlots);
    if (!target) return nothing;
    const activeProvider = target.runners.includes(this._activeProvider)
      ? this._activeProvider
      : target.runners[0];
    return html`
      <style>
        config-native-profiles-section .cp-native-profiles {
          margin-top: 8px;
          padding-top: 8px;
          border-top: 1px solid ${colors.bgCardHover};
        }
        config-native-profiles-section .cp-native-profiles > summary {
          cursor: pointer;
          font-size: ${fonts.sizeXs};
          font-weight: 600;
          color: ${colors.textSecondary};
          user-select: none;
        }
        config-native-profiles-section .cp-native-profiles > summary:hover {
          color: ${colors.textPrimary};
        }
        config-native-profiles-section .cp-native-profiles-body {
          margin-top: 10px;
        }
        config-native-profiles-section .cp-native-profiles-tabs {
          display: inline-flex;
          flex-wrap: wrap;
          border: 1px solid ${colors.bgCardHover};
          border-radius: ${radii.sm};
          background: ${colors.bgInput};
          padding: 2px;
          gap: 2px;
          margin-bottom: 8px;
        }
        config-native-profiles-section .cp-native-profiles-tab {
          border: 1px solid transparent;
          border-radius: 3px;
          background: transparent;
          color: ${colors.textSecondary};
          font-family: ${fonts.mono};
          font-size: ${fonts.sizeXs};
          padding: 4px 9px;
          cursor: pointer;
        }
        config-native-profiles-section .cp-native-profiles-tab:hover {
          color: ${colors.textPrimary};
        }
        config-native-profiles-section .cp-native-profiles-tab.active {
          border-color: ${colors.accent};
          background: ${colors.accent}22;
          color: ${configText.accent};
          font-weight: 600;
        }
      </style>
      <details class="cp-native-profiles" data-testid="config-native-profiles">
        <summary>Named account profiles</summary>
        <div class="cp-native-profiles-body">
          <div
            class="cp-native-profiles-tabs"
            role="tablist"
            aria-label="Account profile providers"
          >
            ${target.runners.map(
              (provider) => html`
                <button
                  type="button"
                  role="tab"
                  class="cp-native-profiles-tab ${activeProvider === provider ? 'active' : ''}"
                  data-testid=${`config-native-profiles-runner-${provider}`}
                  aria-selected=${String(activeProvider === provider)}
                  @click=${() => {
                    this._activeProvider = provider;
                  }}
                >
                  ${runnerLabel(provider)}
                </button>
              `,
            )}
          </div>
          ${keyed(
            target.executionNodeId,
            html`<native-profiles
              .executionNodeId=${target.executionNodeId}
              .runner=${activeProvider}
              .runnerOnly=${true}
              .manageable=${true}
              .showWhenEmpty=${true}
            ></native-profiles>`,
          )}
        </div>
      </details>
    `;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'config-native-profiles-section': ConfigNativeProfilesSection;
  }
}
