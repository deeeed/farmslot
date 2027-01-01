import { css, html, LitElement, nothing, unsafeCSS } from 'lit';
import { customElement, state } from 'lit/decorators.js';

import {
  type GatewayDoctorCheck,
  type GatewayDoctorParams,
  type GatewayDoctorResult,
  type GatewayDoctorSignIn,
  Methods,
  settingsTargetHash,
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
  setupBlockers,
  type SetupFacts,
  type SetupStep,
  setupSteps,
} from './setup-checklist-model.js';

/** The gateway waits up to 10 seconds for an agent CLI to say whether it is signed in. */
const DOCTOR_TIMEOUT_MS = 20_000;
const MARKS = { ready: 'Ready', todo: 'To do', checking: '…', unknown: 'Unknown' };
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
  /** The connection the facts are about; undefined while the checklist is hidden. */
  private about?: number;
  /** Counts the checks, so that an answer to an earlier one is dropped. */
  private run = 0;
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
    this.forget();
    this.about = undefined;
  }

  private get shown(): boolean {
    return this.sources.projects?.length === 0;
  }

  /** What one gateway answered says nothing about the next, nor about itself after a restart. */
  protected override willUpdate(): void {
    const about = this.shown ? gateway.resourceConnectionId : undefined;
    if (this.about === about) return;
    this.about = about;
    this.forget();
    if (about !== undefined) void this.check();
  }

  private forget(): void {
    this.test?.abort();
    this.test = undefined;
    this.microphone = undefined;
    this.run += 1;
    this.checking = false;
    this.error = '';
    this.facts = { microphoneWorks: false };
  }

  private async check(): Promise<void> {
    const run = ++this.run;
    this.checking = true;
    this.error = '';
    let answer: Pick<SetupFacts, 'section' | 'unanswered'>;
    let error = '';
    try {
      const { sections } = await this.askDoctor({ sectionId: 'setup' });
      answer = { section: sections[0], unanswered: false };
    } catch (cause) {
      answer = { section: undefined, unanswered: true };
      error = (await this.isOutdated())
        ? 'This gateway is older than this page and cannot check sign-ins. Update the gateway.'
        : `The checks did not finish: ${errorText(cause)}`;
    }
    if (run !== this.run) return;
    this.facts = { ...this.facts, ...answer };
    this.error = error;
    this.checking = false;
  }

  private askDoctor(params: GatewayDoctorParams): Promise<GatewayDoctorResult> {
    return gateway.request<GatewayDoctorResult>(Methods.GATEWAY_DOCTOR, params, DOCTOR_TIMEOUT_MS);
  }

  /** A gateway from before the `setup` section refuses it, and does not list it. */
  private async isOutdated(): Promise<boolean> {
    try {
      const { availableSections } = await this.askDoctor({ run: false });
      return !availableSections.some(({ id }) => id === 'setup');
    } catch {
      // It does not answer at all: the first error, which the caller shows, already says so.
      return false;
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
      result = { works: false, lines: [{ ok: false, message: errorText(error) }] };
    }
    if (this.test !== test) return;
    this.microphone = result;
    this.facts = { ...this.facts, microphoneWorks: result?.works === true };
  }

  private renderHint({ hint, signIn }: GatewayDoctorCheck) {
    const text = signIn?.next ? `Sign in, then type ${signIn.next} there.` : signIn ? '' : hint;
    return text ? html`<span class="muted"> ${text}</span>` : nothing;
  }

  private renderCheck(check: GatewayDoctorCheck) {
    const { id, label, detail, hint, signIn } = check;
    const passing = check.ok && !check.warn;
    return html`<div class="check" data-testid="setup-check" data-check=${id}>
      <span class="dot ${passing ? 'ok' : check.ok ? 'warn' : 'fail'}"></span>
      <span class="grow">${label}: ${detail}${this.renderHint(check)}</span>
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

  private renderHeard({ lines, works }: MicrophoneSelfTest) {
    return html`<div role="status" data-testid="setup-microphone-result">
      ${lines.map(
        ({ ok, message }) =>
          html`<div class="check">
            <span class="dot ${ok ? 'ok' : 'fail'}"></span><span class="grow">${message}</span>
          </div>`,
      )}
      ${lines[0]?.ok && !works
        ? html`<div class="check">
            <a
              class="btn"
              href=${settingsTargetHash({ section: 'chat-composer' })}
              data-testid="setup-voice-settings"
              >Set up dictation</a
            >
          </div>`
        : nothing}
    </div>`;
  }

  private renderStep(step: SetupStep) {
    const { id, title, why, state } = step;
    const mark = id === 'farm' ? 'Optional' : MARKS[state];
    const heard = this.microphone;
    return html`<li data-testid="setup-step" data-step=${id} data-state=${state}>
      <div class="step">
        <span class="tag mark ${state === 'ready' ? 'ok' : id === 'farm' ? '' : 'warn'}"
          >${mark}</span
        >
        <span class="grow"><strong>${title}</strong> <span class="muted">${why}</span></span>
        ${this.renderAction(step)}
      </div>
      ${id === 'microphone' && heard && heard !== 'testing' ? this.renderHeard(heard) : nothing}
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
