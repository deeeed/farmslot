// Whether a captured Simulator or Device Hub window shows the simulator's own screen. The
// viewer keeps an on-screen window with the simulator's name while it shows "Connecting
// display...", a Start button, an error or nothing, and window lists and capture-helper's
// doctor cannot tell these from a working mirror.
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import { PNG } from 'pngjs';

import { errorMessage } from '@farmslot/recipe-runner';

const exec = promisify(execFile);

export interface RgbaImage {
  data: Uint8Array | Uint8ClampedArray;
  width: number;
  height: number;
}

const SCREENSHOT_TIMEOUT_MS = 10_000;

/** Measured live mirrors score 0.71 to 0.95, placeholders and other screens 0.19 and less. */
const LIVE = 0.5;
const DEAD = 0.3;
/**
 * Every detailed horizontal band has to agree too: a frozen window can share a header with the
 * screen and lack its list. The weakest band of a live mirror measured 0.41, a missing one 0.13.
 */
const LIVE_BAND = 0.25;
/** Share of a band's pixels with detail from which the band counts. */
const DETAILED_BAND = 0.03;
/** Share of a band's width left out at each side when looking for detail. */
const SIDE_SHARE = 0.04;
/** Luminance difference (0-255) that counts as detail. */
const DETAIL = 4;
/** The screen needs detail in this many cells of a grid: a lone logo or panel fits many windows. */
const GRID = { columns: 4, rows: 8 };
const MIN_DETAILED_CELLS = 10;
/** Distance in pixels between the four points that detail compares. */
const DETAIL_STEP = 3;
/** The screen's share of the window width, from a bezel with margins to the whole window. */
const MIN_SHARE = 0.5;
/** Share of the screen's height left out at its top and at its bottom. */
const END_SHARE = 0.08;
const COARSE_WIDTH = 64;
const FINE_WIDTH = 200;

/**
 * `live`: the window shows the simulator's screen. `dead`: it shows something else. `unclear`:
 * the screen has too little detail, is changing, or is rotated against the window.
 */
export type MirrorState = 'live' | 'dead' | 'unclear';

/** The simulator itself gave no picture, so nothing can tell what its window should show. */
export class SimulatorScreenError extends Error {}

/** Compare the window that `captureWindow` returns as a PNG with the simulator's framebuffer. */
export async function readMirror(
  captureWindow: (stagingDir: string) => Promise<Uint8Array>,
  udid: string,
  signal?: AbortSignal,
): Promise<MirrorState> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'simulator-screen-'));
  try {
    const file = path.join(dir, 'screen.png');
    const [window] = await Promise.all([captureWindow(dir), screenshot(udid, file, signal)]);
    return mirrorState(PNG.sync.read(Buffer.from(window)), await readScreen(file));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function screenshot(udid: string, file: string, signal?: AbortSignal): Promise<void> {
  try {
    await exec('xcrun', ['simctl', 'io', udid, 'screenshot', '--type=png', file], {
      timeout: SCREENSHOT_TIMEOUT_MS,
      signal,
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    const killed = error instanceof Error && 'killed' in error && error.killed === true;
    throw new SimulatorScreenError(
      killed
        ? `simctl returned no screenshot within ${SCREENSHOT_TIMEOUT_MS / 1000} s, so the simulator itself is not answering.`
        : `simctl could not take a screenshot of the simulator: ${errorMessage(error)}`,
      { cause: error },
    );
  }
}

async function readScreen(file: string): Promise<RgbaImage> {
  try {
    return PNG.sync.read(await readFile(file));
  } catch (error) {
    throw new SimulatorScreenError('simctl left no readable screenshot of the simulator.', {
      cause: error,
    });
  }
}

export function mirrorState(window: RgbaImage, screen: RgbaImage): MirrorState {
  if (window.width > window.height !== screen.width > screen.height) return 'unclear';
  if (!hasDetail(luminance(withoutEnds(screen), FINE_WIDTH))) return 'unclear';
  const { score, weakestBand } = matchScreen(window, screen);
  if (score < DEAD) return 'dead';
  return score >= LIVE && weakestBand >= LIVE_BAND ? 'live' : 'unclear';
}

/**
 * How well (-1 to 1) the window shows the screen: brightness finds the best centered placement,
 * and the detail there decides, since plain areas and straight edges also fit placeholders.
 */
function matchScreen(
  window: RgbaImage,
  framebuffer: RgbaImage,
): { score: number; weakestBand: number } {
  const middle = withoutEnds(framebuffer);
  const aspect = middle.height / middle.width;
  // Every tried size is scaled from this one, not from the full-size framebuffer.
  const width = Math.min(middle.width, FINE_WIDTH * 2);
  const screen = downscaleRgba(middle, width, Math.min(middle.height, Math.round(width * aspect)));
  const coarse = luminance(window, COARSE_WIDTH);
  let best = { score: -1, width: 0, x: 0, y: 0 };
  for (let width = Math.ceil(coarse.width * MIN_SHARE); width <= coarse.width; width += 1) {
    if (Math.round(width * aspect) > coarse.height) break;
    const template = luminance(screen, width, aspect);
    const center = Math.round((coarse.width - width) / 2);
    best = search(coarse, template, [center - 2, center + 2], [0, coarse.height], best);
  }
  if (best.width === 0) return { score: -1, weakestBand: -1 };
  const fine = detail(luminance(window, FINE_WIDTH));
  const scale = fine.width / coarse.width;
  const [x, y] = [Math.round(best.x * scale), Math.round(best.y * scale)];
  const reach = Math.ceil(scale);
  let refined = { score: -1, width: 0, x: 0, y: 0 };
  for (let delta = -reach; delta <= reach; delta += 1) {
    const width = Math.min(fine.width, Math.round(best.width * scale) + delta);
    const template = detail(luminance(screen, width, aspect));
    refined = search(fine, template, [x - reach, x + reach], [y - reach, y + reach], refined);
  }
  if (refined.width === 0) return { score: -1, weakestBand: -1 };
  const matched = detail(luminance(screen, refined.width, aspect));
  return { score: refined.score, weakestBand: weakestBand(fine, matched, refined) };
}

/** The window draws a camera cutout and rounded corners that the framebuffer does not have. */
function withoutEnds({ data, width, height }: RgbaImage): RgbaImage {
  const cut = Math.round(height * END_SHARE);
  return {
    data: data.slice(cut * width * 4, (height - cut) * width * 4),
    width,
    height: height - 2 * cut,
  };
}

interface Gray {
  data: Float64Array;
  width: number;
  height: number;
}

interface Placement {
  score: number;
  width: number;
  x: number;
  y: number;
}

/** Grayscale at the given width; transparent pixels, as in a window's shadow, count as black. */
function luminance(image: RgbaImage, width: number, aspect = image.height / image.width): Gray {
  const target = Math.min(width, image.width);
  const height = Math.min(image.height, Math.max(1, Math.round(target * aspect)));
  const { data } = downscaleRgba(image, target, height);
  const gray = new Float64Array(target * height);
  for (let index = 0; index < gray.length; index += 1) {
    const at = index * 4;
    gray[index] =
      ((0.299 * data[at]! + 0.587 * data[at + 1]! + 0.114 * data[at + 2]!) * data[at + 3]!) / 255;
  }
  return { data: gray, width: target, height };
}

/** Text, icons and corners; every straight horizontal or vertical edge cancels out. */
function detail({ data, width, height }: Gray): Gray {
  const mixed = new Float64Array(data.length);
  for (let y = DETAIL_STEP; y < height; y += 1)
    for (let x = DETAIL_STEP; x < width; x += 1) {
      const at = y * width + x;
      const above = at - DETAIL_STEP * width;
      mixed[at] = data[at]! - data[at - DETAIL_STEP]! - data[above]! + data[above - DETAIL_STEP]!;
    }
  return { data: mixed, width, height };
}

function hasDetail(screen: Gray): boolean {
  const { data, width, height } = detail(screen);
  const cells = new Set<number>();
  data.forEach((value, at) => {
    if (Math.abs(value) < DETAIL) return;
    const column = Math.floor(((at % width) * GRID.columns) / width);
    cells.add(Math.floor((Math.floor(at / width) * GRID.rows) / height) * GRID.columns + column);
  });
  return cells.size >= MIN_DETAILED_CELLS;
}

/**
 * Lowest correlation among the bands where the screen or the window has detail: content that only
 * one of them shows makes its band 0.
 */
function weakestBand(image: Gray, template: Gray, { x, y }: Placement): number {
  const { width } = template;
  let weakest = 1;
  for (let band = 0; band < GRID.rows; band += 1) {
    const top = Math.round((band * template.height) / GRID.rows);
    const bottom = Math.round(((band + 1) * template.height) / GRID.rows);
    const part = {
      data: template.data.subarray(top * width, bottom * width),
      width,
      height: bottom - top,
    };
    if (!detailedBand(part, 0, 0, part) && !detailedBand(image, x, y + top, part)) continue;
    weakest = Math.min(weakest, correlation(image, part, x, y + top));
  }
  return weakest;
}

/** Whether the area of `size` at x, y has detail, leaving out its sides, where the window's bezel may show. */
function detailedBand(image: Gray, x: number, y: number, size: Gray): boolean {
  const inset = Math.round(size.width * SIDE_SHARE);
  let detailed = 0;
  for (let row = y; row < y + size.height; row += 1)
    for (let column = x + inset; column < x + size.width - inset; column += 1)
      if (Math.abs(image.data[row * image.width + column]!) >= DETAIL) detailed += 1;
  return detailed >= (size.width - 2 * inset) * size.height * DETAILED_BAND;
}

function search(
  image: Gray,
  template: Gray,
  [left, right]: [number, number],
  [top, bottom]: [number, number],
  best: Placement,
): Placement {
  let found = best;
  for (let y = Math.max(0, top); y <= Math.min(bottom, image.height - template.height); y += 1)
    for (let x = Math.max(0, left); x <= Math.min(right, image.width - template.width); x += 1) {
      const score = correlation(image, template, x, y);
      if (score > found.score) found = { score, width: template.width, x, y };
    }
  return found;
}

/**
 * Normalized cross-correlation of the detail within each row; 0 where the window has none.
 * Leaving out each row's mean keeps the viewer's own horizontal edges from deciding the placement.
 */
function correlation(image: Gray, template: Gray, left: number, top: number): number {
  const { width, height } = template;
  let varianceA = 0;
  let varianceB = 0;
  let covariance = 0;
  for (let y = 0; y < height; y += 1) {
    const row = (top + y) * image.width + left;
    const line = y * width;
    let sumA = 0;
    let sumB = 0;
    let sumAA = 0;
    let sumBB = 0;
    let sumAB = 0;
    for (let x = 0; x < width; x += 1) {
      const a = image.data[row + x]!;
      const b = template.data[line + x]!;
      sumA += a;
      sumB += b;
      sumAA += a * a;
      sumBB += b * b;
      sumAB += a * b;
    }
    varianceA += sumAA - (sumA * sumA) / width;
    varianceB += sumBB - (sumB * sumB) / width;
    covariance += sumAB - (sumA * sumB) / width;
  }
  const flat = width * height * 0.01;
  return varianceA < flat || varianceB < flat ? 0 : covariance / Math.sqrt(varianceA * varianceB);
}

/** Area-averaging downscaler; the target may not exceed the image. */
function downscaleRgba(image: RgbaImage, width: number, height: number): RgbaImage {
  const row = image.width * 4;
  const across = shrink(image.data, [image.width, width], [4, 4], [image.height, row, width * 4]);
  const data = shrink(across, [image.height, height], [width * 4, width * 4], [width, 4, 4]);
  return { data, width, height };
}

/** Average RGBA pixels along one axis, for each of `lines` parallel lines. */
function shrink(
  source: RgbaImage['data'],
  [from, to]: [number, number],
  [sourceStep, targetStep]: [number, number],
  [lines, sourceLine, targetLine]: [number, number, number],
): RgbaImage['data'] {
  if (from === to) return source;
  const target = new Uint8ClampedArray(lines * to * 4);
  const scale = from / to;
  for (let pixel = 0; pixel < to; pixel += 1) {
    const start = pixel * scale;
    const end = Math.min(from, start + scale);
    for (let line = 0; line < lines; line += 1)
      for (let channel = 0; channel < 4; channel += 1) {
        let sum = 0;
        for (let at = Math.floor(start); at < end; at += 1)
          sum +=
            source[line * sourceLine + at * sourceStep + channel]! *
            (Math.min(at + 1, end) - Math.max(at, start));
        target[line * targetLine + pixel * targetStep + channel] = sum / (end - start);
      }
  }
  return target;
}
