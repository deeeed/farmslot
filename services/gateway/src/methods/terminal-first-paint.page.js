/* global BENCH_TOKEN */
// Runs in the page before its own code. terminal-first-paint.live.ts defines BENCH_TOKEN, the UI
// credential.
/**
 * Watches a program that repaints its whole screen, with its frame number on every row. A torn
 * paint shows rows of two frames, or misses rows. The layout also moves by less than a text row
 * every second, as a banner or scrollbar does, which must not resize the shared PTY.
 */
function watchRepaints(bench, element, ms, rows) {
  const report = { paints: 0, torn: 0, renders: 0, resizes: bench.resizes };
  const performUpdate = element.performUpdate;
  element.performUpdate = function () {
    report.renders += 1;
    return performUpdate.call(this);
  };
  const container = element.shadowRoot.querySelector('.xterm').parentElement;
  let nudged = false;
  const nudge = setInterval(() => {
    nudged = !nudged;
    container.style.paddingRight = nudged ? '1px' : '';
  }, 1000);
  const end = performance.now() + ms;
  return new Promise((resolve) => {
    let previous = '';
    const look = () => {
      const shown = [...bench.screen().matchAll(/frame (\d+) x{70}/g)].map((match) => match[1]);
      const state = shown.join();
      if (state !== previous) {
        previous = state;
        report.paints += 1;
        if (shown.length !== rows || new Set(shown).size !== 1) report.torn += 1;
      }
      if (performance.now() < end) return void requestAnimationFrame(look);
      clearInterval(nudge);
      container.style.paddingRight = '';
      delete element.performUpdate;
      report.resizes = bench.resizes - report.resizes;
      resolve(report);
    };
    requestAnimationFrame(look);
  });
}

(() => {
  localStorage.setItem('farmslot.gateway.token', BENCH_TOKEN);
  const walk = (root) =>
    [...root.querySelectorAll('*')].flatMap((element) =>
      element.shadowRoot ? [element, ...walk(element.shadowRoot)] : [element],
    );
  const bench = {
    subscribedAt: 0,
    subscribes: 0,
    resizes: 0,
    clipboard: [],
    walk,
    screen: () => '',
    paint,
    click,
    watchRepaints: (ms, rows) => watchRepaints(bench, view(), ms, rows),
  };
  const send = WebSocket.prototype.send;
  WebSocket.prototype.send = function (data) {
    if (typeof data === 'string' && data.includes('"method":"terminal.subscribe"')) {
      bench.subscribedAt ||= performance.now();
      bench.subscribes += 1;
    }
    if (typeof data === 'string' && data.includes('"method":"terminal.resize"')) bench.resizes += 1;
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
