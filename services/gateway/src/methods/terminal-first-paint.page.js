/* global BENCH_TOKEN */
// Runs in the page before its own code. terminal-first-paint.live.ts defines BENCH_TOKEN, the UI
// credential.
(() => {
  localStorage.setItem('farmslot.gateway.token', BENCH_TOKEN);
  const walk = (root) =>
    [...root.querySelectorAll('*')].flatMap((element) =>
      element.shadowRoot ? [element, ...walk(element.shadowRoot)] : [element],
    );
  const bench = {
    subscribedAt: 0,
    subscribes: 0,
    clipboard: [],
    walk,
    screen: () => '',
    paint,
    click,
  };
  const send = WebSocket.prototype.send;
  WebSocket.prototype.send = function (data) {
    if (typeof data === 'string' && data.includes('"method":"terminal.subscribe"')) {
      bench.subscribedAt ||= performance.now();
      bench.subscribes += 1;
    }
    return send.call(this, data);
  };
  Object.defineProperty(navigator, 'clipboard', {
    value: { writeText: async (text) => void bench.clipboard.push(text) },
  });
  document.execCommand = () => {
    bench.clipboard.push('execCommand');
    return true;
  };
  let slot = '';
  const view = () =>
    walk(document).find(
      (element) => element.matches('terminal-view') && Reflect.get(element, 'slotId') === slot,
    );
  const text = () =>
    [...(view()?.shadowRoot?.querySelectorAll('.xterm-rows > div') ?? [])]
      .map((row) => row.textContent ?? '')
      .join('\n');
  bench.screen = text;
  function click(selector, label) {
    const [host, target] = selector.includes(' ') ? selector.split(' ') : ['', selector];
    walk(document)
      .filter((element) => !host || element.matches(host))
      .flatMap((element) =>
        host ? [...(element.shadowRoot?.querySelectorAll(target) ?? [])] : [element],
      )
      .find((element) => element.matches(target) && element.textContent?.includes(label))
      ?.dispatchEvent(new MouseEvent('click', { bubbles: true, composed: true }));
  }
  function paint(slotId) {
    bench.subscribedAt = 0;
    slot = slotId;
    const marker = `READY-${slotId}`;
    location.hash = `terminal/${slotId}`;
    return new Promise((resolve, reject) => {
      const deadline = performance.now() + 15_000;
      let textMs = 0;
      let frames = 0;
      const look = () => {
        const now = performance.now();
        frames += 1;
        if (now > deadline) {
          const overlay = view()?.shadowRoot?.querySelector('.loading-overlay')?.textContent;
          return reject(
            new Error(
              `no paint: subscribed=${bench.subscribedAt} overlay=${overlay} frames=${frames} textMs=${textMs} visible=${document.visibilityState} ${text().slice(0, 300)}`,
            ),
          );
        }
        if (bench.subscribedAt && text().includes(marker)) {
          textMs ||= now - bench.subscribedAt;
          if (!view()?.shadowRoot?.querySelector('.loading-overlay'))
            return resolve({ textMs, visibleMs: now - bench.subscribedAt });
        }
        requestAnimationFrame(look);
      };
      requestAnimationFrame(look);
    });
  }
  Object.assign(window, { bench });
})();
