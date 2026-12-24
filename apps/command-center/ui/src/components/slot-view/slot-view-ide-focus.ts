/** What can take the focus after a closed editor tab, the nearest first. */
function nextInFocus(view: HTMLElement): HTMLElement | undefined {
  const panes = [...view.querySelectorAll('.sv-ide-pane')].sort(
    (left, right) =>
      Number(right.classList.contains('focused')) - Number(left.classList.contains('focused')),
  );
  const tabs = panes.map((pane) =>
    pane.querySelector('tab-bar')?.shadowRoot?.querySelector<HTMLElement>('.tab[tabindex="0"]'),
  );
  const others = ['.sv-tab-action', '.sv-panel-tab[aria-selected="true"]', '.sv-activity-btn'];
  return [...tabs, ...others.map((name) => view.querySelector<HTMLElement>(name))]
    .filter((element) => element instanceof HTMLElement)
    .find((element) => element.checkVisibility());
}

/**
 * Closing a tab, by its own keys or the shortcut, can take what had the focus off the page, and its
 * pane with it. Then the focus goes to what is left instead of being lost.
 */
export function keepEditorFocus(view: HTMLElement): void {
  if (!view.querySelector('.sv-ide-editors:focus-within')) return;
  requestAnimationFrame(() => {
    const { activeElement } = document;
    if (!activeElement || activeElement === document.body) nextInFocus(view)?.focus();
  });
}
