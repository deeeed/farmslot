import { css, html, LitElement, nothing, unsafeCSS } from 'lit';
import { customElement, state } from 'lit/decorators.js';

import {
  type CredentialListResult,
  type GatewayDoctorCheck,
  type GatewayDoctorResult,
  type GatewayDoctorSignIn,
  Methods,
  viewToggleField,
} from '@farmslot/protocol';

import { gateway } from '../../gateway-client.js';
import { colors } from '../../styles/theme-tokens.js';
import { copyTextToClipboard } from '../../utils/clipboard.js';
import { useViewState } from '../../utils/view-state.js';
import { requestCompanionPairing } from '../app-shell/companion-pairing-event.js';
import { frontDoorStyles } from '../front-door/front-door-styles.js';
import { ProjectSources } from '../project-packs/project-sources.js';

import type { MicrophoneSelfTest } from './microphone-self-test.js';
import {
  pairedDeviceCount,
  setupBlockers,
  type SetupFacts,
  type SetupStep,
  setupSteps,
} from './setup-checklist-model.js';

/** The gateway waits up to 10 seconds for an agent CLI to say whether it is signed in. */
const DOCTOR_TIMEOUT_MS = 20_000;
const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** What an empty farm still needs, each with the button that settles it. Gone with the first project. */
@customElement('setup-checklist')
export class SetupChecklist extends LitElement {
  private readonly sources = new ProjectSources(this);
  private readonly view = useViewState(this);
  @state() private facts: SetupFacts = { microphoneWorks: false };
  @state() private checking = false;
  @state() private error = '';
  @state() private busy = '';
  @state() private notice = '';
  @state() private microphone?: MicrophoneSelfTest | 'testing';
  private asked?: number;
  private test?: AbortController;

  static styles = [
    frontDoorStyles,
    css`
      /* No box of its own, so it leaves no gap while it shows nothing. */
      :host {
        display: contents;
      }
      section {
        padding: 14px 16px;
        border: 1px solid ${unsafeCSS(colors.accent)};
        border-radius: 10px;
      }
      header,
      .step,
      .check {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: 6px 12px;
      }
      h2 {
        margin: 0;
        font-size: 1rem;
      }
      ol {
        display: grid;
        gap: 2px;
        margin: 10px 0 0;
        padding: 0;
        list-style: none;
      }
      li {
        padding: 8px 0;
        border-top: 1px solid ${unsafeCSS(colors.bgCardHover)};
      }
      .grow {
        flex: 1 1 260px;
        min-width: 0;
        overflow-wrap: anywhere;
      }
      .mark {
        width: 74px;
        justify-content: center;
      }
      .check {
        padding: 4px 0 0 86px;
      }
      .check .grow {
        flex-basis: 200px;
      }
      p {
        margin: 6px 0 0;
      }
      @media (max-width: 720px) {
        .check {
          padding-left: 0;
        }
      }
    `,
  ];

  override disconnectedCallback(): void {
    super.disconnectedCallback();
    this.test?.abort();
  }

  private get shown(): boolean {
    return this.sources.projects?.length === 0;
  }

  /** Once per connection, so a gateway that restarted is asked again. */
  protected override updated(): void {
    const connection = gateway.resourceConnectionId;
    if (!this.shown || this.asked === connection) return;
    this.asked = connection;
    void this.check();
  }

  private async check(): Promise<void> {
    if (this.checking) return;
    this.checking = true;
    this.error = '';
    try {
      await Promise.all([
        gateway
          .request<GatewayDoctorResult>(
            Methods.GATEWAY_DOCTOR,
            { sectionId: 'setup' },
            DOCTOR_TIMEOUT_MS,
          )
          .then(({ sections: [section] }) => (this.facts = { ...this.facts, section })),
        gateway
          .request<CredentialListResult>(Methods.CREDENTIAL_LIST, { includeRevoked: false })
          .then((list) => (this.facts = { ...this.facts, pairedDevices: pairedDeviceCount(list) })),
      ]);
    } catch (error) {
      this.error = `Some checks did not finish: ${errorText(error)}`;
    } finally {
      this.checking = false;
    }
  }

  private async signIn(id: string, signIn: GatewayDoctorSignIn): Promise<void> {
    this.busy = id;
    this.error = '';
    try {
      const { openSignInTerminal } = await import('./sign-in-terminal.js');
      // The node of a gateway that just started may have joined after the checks ran.
      if (!signIn.machine) await this.check();
      const now = this.facts.section?.checks.find((check) => check.id === id)?.signIn;
      await openSignInTerminal(now ?? signIn);
    } catch (error) {
      this.error = errorText(error);
    } finally {
      this.busy = '';
    }
  }

  private async copy(command: string): Promise<void> {
    try {
      await copyTextToClipboard(command);
      this.notice = `Copied: ${command}`;
    } catch (error) {
      this.error = errorText(error);
    }
  }

  private async testMicrophone(): Promise<void> {
    this.test?.abort();
    const test = (this.test = new AbortController());
    this.microphone = 'testing';
    let result: MicrophoneSelfTest | undefined;
    try {
      const { testMicrophone } = await import('./microphone-self-test.js');
      const speech = gateway.authenticatedConnection?.capabilities?.voiceStt;
      result = await testMicrophone(speech, test.signal);
    } catch (error) {
      result = { works: false, message: errorText(error) };
    }
    if (this.test !== test) return;
    this.microphone = result;
    this.facts = { ...this.facts, microphoneWorks: result?.works === true };
  }

  private renderCheck(check: GatewayDoctorCheck) {
    const { id, label, detail, hint, signIn } = check;
    const passing = check.ok && !check.warn;
    return html`<div class="check" data-testid="setup-check" data-check=${id}>
      <span class="dot ${passing ? 'ok' : check.ok ? 'warn' : 'fail'}"></span>
      <span class="grow"
        >${label}:
        ${detail}${signIn || !hint ? nothing : html`<span class="muted"> ${hint}</span>`}</span
      >
      ${signIn
        ? html`<button
            type="button"
            class="btn"
            data-testid="setup-sign-in"
            title=${`Opens a terminal on the gateway machine and runs: ${signIn.command}`}
            ?disabled=${this.busy !== ''}
            @click=${() => void this.signIn(id, signIn)}
          >
            ${this.busy === id ? 'Opening…' : 'Sign in'}
          </button>`
        : nothing}
      ${signIn
        ? html`<button
            type="button"
            class="btn quiet"
            title=${hint ?? ''}
            @click=${() => void this.copy(signIn.command)}
          >
            Copy command
          </button>`
        : nothing}
    </div>`;
  }

  private renderAction({ id, state }: SetupStep) {
    if (id === 'microphone') {
      const testing = this.microphone === 'testing';
      return html`<button
        type="button"
        class="btn"
        data-testid="setup-test-microphone"
        ?disabled=${testing}
        @click=${() => void this.testMicrophone()}
      >
        ${testing
          ? 'Listening, say something…'
          : this.microphone
            ? 'Test again'
            : 'Test microphone'}
      </button>`;
    }
    if (id === 'companion')
      return html`<button
        type="button"
        class="btn"
        data-testid="setup-pair-companion"
        @click=${requestCompanionPairing}
      >
        ${state === 'ready' ? 'Pair another' : 'Show QR code'}
      </button>`;
    if (id === 'farm')
      return html`<a class="btn" href="#import" data-testid="setup-import-farm">Import a pack</a>`;
    return nothing;
  }

  private renderStep(step: SetupStep) {
    const { id, title, why, state } = step;
    const mark =
      id === 'farm' ? 'Optional' : { ready: 'Ready', todo: 'To do', checking: '…' }[state];
    const heard = this.microphone;
    return html`<li data-testid="setup-step" data-step=${id} data-state=${state}>
      <div class="step">
        <span class="tag mark ${state === 'ready' ? 'ok' : id === 'farm' ? '' : 'warn'}"
          >${mark}</span
        >
        <span class="grow"><strong>${title}</strong> <span class="muted">${why}</span></span>
        ${this.renderAction(step)}
      </div>
      ${id === 'microphone' && heard && heard !== 'testing'
        ? html`<div class="check" role="status" data-testid="setup-microphone-result">
            <span class="dot ${heard.works ? 'ok' : 'fail'}"></span>
            <span class="grow">${heard.message}</span>
          </div>`
        : nothing}
      ${step.checks.map((check) => this.renderCheck(check))}
    </li>`;
  }

  override render() {
    if (!this.shown) return nothing;
    const steps = setupSteps(this.facts);
    const blockers = setupBlockers(steps);
    // Folded once nothing is left to do, until the reader says otherwise.
    const field = viewToggleField('panels', 'setup', blockers.length > 0);
    const open = this.view.get(field);
    return html`<section data-testid="setup-checklist" aria-labelledby="setup-title">
      <header>
        <h2 id="setup-title" class="grow">
          Get ready
          <span class="muted" data-testid="setup-progress"
            >${steps.length - 1 - blockers.length} of ${steps.length - 1} ready</span
          >
        </h2>
        <button
          type="button"
          class="btn quiet"
          data-testid="setup-recheck"
          ?disabled=${this.checking}
          @click=${() => void this.check()}
        >
          ${this.checking ? 'Checking…' : 'Check again'}
        </button>
        <button
          type="button"
          class="btn quiet"
          data-testid="setup-toggle"
          aria-expanded=${String(open)}
          @click=${() => this.view.set(field, !open, 'replace')}
        >
          ${open ? 'Hide' : 'Show'}
        </button>
      </header>
      ${this.error ? html`<p class="error" role="alert">${this.error}</p>` : nothing}
      ${this.notice ? html`<p class="notice" role="status">${this.notice}</p>` : nothing}
      ${open
        ? html`<ol>
            ${steps.map((step) => this.renderStep(step))}
          </ol>`
        : nothing}
    </section>`;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'setup-checklist': SetupChecklist;
  }
}
