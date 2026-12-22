import { html } from 'lit';
import { live } from 'lit/directives/live.js';

/** New Chat's opt-in: the chat gets the short Observable Work rule and reports its steps. */
export function renderObservableWorkToggle(options: {
  checked: boolean;
  disabled: boolean;
  onChange: (checked: boolean) => void;
}) {
  return html`<label
    class="observable-work-toggle"
    style="display:flex;flex-direction:row;align-items:center;gap:8px"
    title="Ask the agent to report its steps, so you can follow them in the chat header"
    ><input
      type="checkbox"
      style="width:auto;margin:0"
      data-testid="native-observable-work"
      .checked=${live(options.checked)}
      ?disabled=${options.disabled}
      @change=${(event: Event) => {
        if (event.target instanceof HTMLInputElement) options.onChange(event.target.checked);
      }}
    />Observable work: show a live step checklist</label
  >`;
}
