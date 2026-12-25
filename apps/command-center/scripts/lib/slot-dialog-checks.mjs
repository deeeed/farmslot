// What the dialogs that list runs keep while they get faster: readable text and borders, a search bar
// that reaches the top edge when it sticks, and no sideways scroll.
import assert from 'node:assert/strict';

/** Reads one open dialog, scrolled down, in the page. */
function readDialog(tag) {
  const root = document.querySelector('slot-view').querySelector(tag).shadowRoot;
  const body = root.querySelector('.sm-body');
  const canvas = new OffscreenCanvas(1, 1).getContext('2d', { willReadFrequently: true });
  const over = (below, color) => {
    canvas.fillStyle = `rgb(${below.join()})`;
    canvas.fillRect(0, 0, 1, 1);
    canvas.fillStyle = color;
    canvas.fillRect(0, 0, 1, 1);
    return [...canvas.getImageData(0, 0, 1, 1).data].slice(0, 3);
  };
  const luminance = (rgb) => {
    const [r, g, b] = rgb.map((value) => {
      const part = value / 255;
      return part <= 0.04045 ? part / 12.92 : ((part + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const contrast = (one, other) => {
    const [dark, light] = [luminance(one), luminance(other)].sort((a, b) => a - b);
    return (light + 0.05) / (dark + 0.05);
  };
  const behind = (element) => {
    const layers = [];
    for (let at = element; at; at = at.parentElement ?? at.getRootNode().host)
      layers.push(getComputedStyle(at).backgroundColor);
    return layers.reverse().reduce(over, [0, 0, 0]);
  };
  const text = [];
  const borders = [];
  for (const element of root.querySelectorAll('.sm-panel *')) {
    const style = getComputedStyle(element);
    if (style.visibility === 'hidden' || element.matches(':disabled')) continue;
    const name = `${element.localName}.${element.className}`;
    const words = [...element.childNodes].some((node) => node.nodeType === 3 && node.data.trim());
    const back = behind(element);
    if (words) text.push([contrast(over(back, style.color), back), name]);
    if (element.matches('button, input, .sm-btn')) {
      const outside = behind(element.parentElement);
      borders.push([contrast(over(outside, style.borderTopColor), outside), name]);
    }
  }
  const lowest = (list) => list.sort(([a], [b]) => a - b)[0];
  return {
    text: lowest(text),
    border: lowest(borders),
    scrolled: body.scrollTop,
    stickyOffset:
      root.querySelector('.sm-toolbar').getBoundingClientRect().top -
      body.getBoundingClientRect().top,
    sideways: [document.documentElement, body].map((e) => e.scrollWidth - e.clientWidth),
  };
}

export async function checkDialog(evaluate, tag) {
  const read = await evaluate(`(${readDialog})(${JSON.stringify(tag)})`);
  assert.ok(read.scrolled > 0, `${tag} scrolls`);
  assert.equal(read.stickyOffset, 0, `${tag} keeps its search bar at the top edge`);
  assert.deepEqual(read.sideways, [0, 0], `${tag} does not scroll sideways`);
  assert.ok(read.text[0] >= 4.5, `${tag} text contrast: ${read.text}`);
  assert.ok(read.border[0] >= 3, `${tag} border contrast: ${read.border}`);
  return read;
}
