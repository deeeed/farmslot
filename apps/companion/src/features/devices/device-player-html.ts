import type { StreamFrameV2 } from '@farmslot/protocol';

/** Reserved TLD: an https origin makes the page a secure context, which WebCodecs requires. */
export const PLAYER_ORIGIN = 'https://farmslot-device-player.invalid';
export const PLAYER_DOCUMENT = `${PLAYER_ORIGIN}/`;

/** Generations and size of the frame the operator is looking at. */
export interface PaintedFrame {
  captureGen: number;
  geomGen: number;
  geometryTrusted: boolean;
  width: number;
  height: number;
}

export type PlayerMessage =
  | { type: 'ready'; supported: boolean }
  | ({ type: 'painted' } & PaintedFrame)
  | { type: 'progress'; received: number; painted: number; fps: number }
  | { type: 'needKeyframe' }
  | { type: 'decodeError'; message: string };

/** The page is our own document and has no other sender, so its messages are typed by contract. */
export function parsePlayerMessage(raw: string): PlayerMessage {
  return JSON.parse(raw) as PlayerMessage;
}

function toBase64(bytes: Uint8Array): string {
  let binary = '';
  // `apply` has an argument limit; keyframes exceed it.
  for (let at = 0; at < bytes.length; at += 0x2000)
    binary += String.fromCharCode(...bytes.subarray(at, at + 0x2000));
  return btoa(binary);
}

/** Only base64 and numbers reach the script text. */
export function playerFrameScript(frame: StreamFrameV2): string {
  const info = JSON.stringify({
    key: frame.keyFrame,
    catchUp: frame.catchUp === true,
    pts: frame.capturePtsUs,
    captureGen: frame.captureGen,
    geomGen: frame.geomGen,
    geometryTrusted: frame.geometryTrusted,
    width: frame.width,
    height: frame.height,
  });
  return `FarmslotPlayer.frame(${info},"${toBase64(frame.payload)}");true;`;
}

/**
 * ADR-081 §3.5 in a page that can reach nothing: no network, no storage, no credential. Frames
 * arrive by injection, and the page reports what it painted.
 */
const PLAYER_JS = `
(function () {
  var MAX_QUEUE = 2, REPORT_EVERY = 10;
  var canvas = document.getElementById('screen');
  var ctx = canvas.getContext('2d', { alpha: false, desynchronized: true });
  var decoder = null, generation = 0, config = '', waiting = true, askedAt = -1000;
  var pending = null, raf = 0, shown = '';
  var infos = new Map(), received = 0, painted = 0, times = [];

  function post(message) {
    window.ReactNativeWebView.postMessage(JSON.stringify(message));
  }
  function report() {
    var now = performance.now();
    times = times.filter(function (time) { return now - time < 1000; });
    post({ type: 'progress', received: received, painted: painted, fps: times.length });
  }
  function askKeyframe() {
    if (performance.now() - askedAt < 1000) return;
    askedAt = performance.now();
    post({ type: 'needKeyframe' });
  }
  function toBytes(base64) {
    var text = atob(base64), out = new Uint8Array(text.length);
    for (var i = 0; i < text.length; i++) out[i] = text.charCodeAt(i);
    return out;
  }
  // Annex B: every unit follows 00 00 01, with an optional extra leading zero.
  function units(data) {
    var found = [], start = -1;
    for (var at = data.indexOf(1); at >= 0; at = data.indexOf(1, at + 1)) {
      if (at < 2 || data[at - 1] !== 0 || data[at - 2] !== 0) continue;
      if (start >= 0) found.push(data.subarray(start, data[at - 3] === 0 ? at - 3 : at - 2));
      start = at + 1;
    }
    if (start >= 0) found.push(data.subarray(start));
    return found.filter(function (unit) { return unit.length > 0; });
  }
  function lengthPrefixed(list) {
    var size = list.reduce(function (sum, unit) { return sum + 4 + unit.length; }, 0);
    var out = new Uint8Array(size), view = new DataView(out.buffer), at = 0;
    list.forEach(function (unit) {
      view.setUint32(at, unit.length);
      out.set(unit, at + 4);
      at += 4 + unit.length;
    });
    return out;
  }
  function avcRecord(sps, pps) {
    return Uint8Array.from([1, sps[1], sps[2], sps[3], 255, 225, sps.length >> 8, sps.length & 255]
      .concat(Array.from(sps), [1, pps.length >> 8, pps.length & 255], Array.from(pps)));
  }
  function drop() {
    generation++;
    if (decoder && decoder.state !== 'closed') decoder.close();
    if (pending) pending.close();
    decoder = pending = null;
    infos.clear();
    config = '';
    waiting = true;
  }
  function fail(error) {
    drop();
    post({ type: 'decodeError', message: String((error && error.message) || error) });
    askKeyframe();
  }
  function configure(sps, pps) {
    drop();
    var mine = generation;
    decoder = new VideoDecoder({
      output: function (frame) {
        if (mine !== generation) return frame.close();
        if (pending) pending.close();
        pending = frame;
        if (!raf) raf = requestAnimationFrame(paint);
      },
      error: function (error) { if (mine === generation) fail(error); }
    });
    var hex = Array.from(sps.subarray(1, 4), function (byte) {
      return byte.toString(16).padStart(2, '0');
    }).join('');
    decoder.configure({
      codec: 'avc1.' + hex, description: avcRecord(sps, pps), optimizeForLatency: true
    });
  }
  function paint() {
    raf = 0;
    if (!pending) return;
    var frame = pending, info = infos.get(frame.timestamp);
    pending = null;
    if (canvas.width !== frame.displayWidth || canvas.height !== frame.displayHeight) {
      canvas.width = frame.displayWidth;
      canvas.height = frame.displayHeight;
    }
    ctx.drawImage(frame, 0, 0);
    frame.close();
    painted++;
    times.push(performance.now());
    infos.forEach(function (_, pts) { if (pts <= frame.timestamp) infos.delete(pts); });
    if (!info) return;
    var next = JSON.stringify({
      type: 'painted', captureGen: info.captureGen, geomGen: info.geomGen,
      geometryTrusted: info.geometryTrusted, width: canvas.width, height: canvas.height
    });
    if (next === shown) return;
    shown = next;
    window.ReactNativeWebView.postMessage(next);
  }
  function decode(info, data) {
    var sps = null, pps = null;
    var slices = units(data).filter(function (unit) {
      var kind = unit[0] & 31;
      if (kind === 7) sps = unit;
      if (kind === 8) pps = unit;
      return kind !== 7 && kind !== 8;
    });
    // Both parameter sets come from one keyframe; the decoder never sees half a change.
    if (info.key && sps && pps && String(sps) + '|' + String(pps) !== config) {
      if (Math.min(info.width, info.height) < 2 || Math.max(info.width, info.height) > 8192) return;
      configure(sps, pps);
      config = String(sps) + '|' + String(pps);
    }
    var behind = decoder && !info.catchUp && decoder.decodeQueueSize > MAX_QUEUE;
    if (!info.key && (waiting || behind)) {
      waiting = true;
      askKeyframe();
      return;
    }
    if (!decoder || slices.length === 0) return;
    infos.set(info.pts, info);
    decoder.decode(new EncodedVideoChunk({
      type: info.key ? 'key' : 'delta', timestamp: info.pts, data: lengthPrefixed(slices)
    }));
    waiting = false;
  }
  window.FarmslotPlayer = {
    frame: function (info, base64) {
      received++;
      try { decode(info, toBytes(base64)); } catch (error) { fail(error); }
      if (received % REPORT_EVERY === 0) report();
    }
  };
  setInterval(report, 1000);
  post({ type: 'ready', supported: typeof VideoDecoder === 'function' });
})();`;

export const PLAYER_HTML = `<!doctype html>
<html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'">
<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no">
<style>html,body{margin:0;height:100%;background:#000;overflow:hidden}
canvas{display:block;width:100%;height:100%;object-fit:contain}</style></head>
<body><canvas id="screen" width="2" height="2"></canvas><script>${PLAYER_JS}</script></body></html>`;
