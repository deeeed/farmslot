// Preloaded into an isolated gateway: records every frame it queues and every socket it closes,
// with the bytes still waiting on that socket, so a proof can act on the real backlog.
import { appendFileSync } from 'node:fs';

import { WebSocket } from 'ws';

const file = process.env.FARMSLOT_WS_BACKLOG_PROBE;
const ids = new WeakMap();
let sockets = 0;
const record = (socket, entry) => {
  if (!ids.has(socket)) ids.set(socket, ++sockets);
  const line = { socket: ids.get(socket), waiting: socket.bufferedAmount, ...entry };
  appendFileSync(file, `${JSON.stringify(line)}\n`);
};

if (file) {
  const { send, close } = WebSocket.prototype;
  WebSocket.prototype.send = function probedSend(data, ...rest) {
    send.call(this, data, ...rest);
    const response = typeof data === 'string' && data.startsWith('{"type":"res"');
    record(this, { bytes: data.length, response });
  };
  WebSocket.prototype.close = function probedClose(code, ...rest) {
    record(this, { closed: code ?? null });
    close.call(this, code, ...rest);
  };
}
