/**
 * Minimal Chrome DevTools Protocol client: request/response only (events are ignored), flat sessions via `sessionId`.
 *
 * It speaks WebSocket itself, over node:http, rather than through Node's global WebSocket. That one always offers
 * permessage-deflate, Chrome accepts, and Node then drops the connection (code 1006) on any compressed message over
 * 4 MB, with no option to raise it: the MHTML snapshot of a page with a few MB of images (threejs.org) never arrived.
 * Here no extension is offered, so Chrome sends plain frames of any size.
 */
import http from "node:http";
import crypto from "node:crypto";
import type { Duplex } from "node:stream";

export interface Cdp {
  send<T = any>(method: string, params?: object, sessionId?: string): Promise<T>;
  close(): void;
}

const OP_CONTINUATION = 0, OP_TEXT = 1, OP_CLOSE = 8, OP_PING = 9, OP_PONG = 10;
/**
 * Largest message accepted. A bigger one drops the connection (the capture fails as capture_failed) rather than
 * reaching V8's string limit (about 512 Mi chars), which would throw outside any request and end the process.
 * Observed messages are at most about 41 MB (a page snapshot).
 */
export const MAX_MESSAGE_BYTES = 128 * 1024 * 1024;
const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const LOOPBACK = ["127.0.0.1", "localhost", "[::1]"];

/** One client frame (client frames are masked, RFC 6455 5.3). */
function frame(opcode: number, payload: Buffer): Buffer {
  const len = payload.length;
  const head = Buffer.alloc(len < 126 ? 2 : len < 65536 ? 4 : 10);
  head[0] = 0x80 | opcode;
  if (len < 126) head[1] = 0x80 | len;
  else if (len < 65536) [head[1], head[2], head[3]] = [0x80 | 126, len >> 8, len & 0xff];
  else {
    head[1] = 0x80 | 127;
    head.writeBigUInt64BE(BigInt(len), 2);
  }
  const mask = crypto.randomBytes(4);
  const body = Buffer.allocUnsafe(len);
  for (let i = 0; i < len; i++) body[i] = payload[i] ^ mask[i & 3];
  return Buffer.concat([head, mask, body]);
}

/** Opens the WebSocket: loopback ws: only, no extensions offered or accepted, the server's Accept key checked. */
function upgrade(wsUrl: string): Promise<Duplex> {
  const failed = () => new Error(`CDP connection to ${wsUrl} failed`);
  let url: URL;
  try {
    url = new URL(wsUrl);
  } catch {
    return Promise.reject(failed());
  }
  if (url.protocol !== "ws:" || !LOOPBACK.includes(url.hostname)) return Promise.reject(failed());
  const key = crypto.randomBytes(16).toString("base64");
  const accept = crypto.createHash("sha1").update(key + WS_GUID).digest("base64");
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: url.hostname.replace(/^\[|\]$/g, ""),
      port: url.port,
      path: url.pathname + url.search,
      headers: { Connection: "Upgrade", Upgrade: "websocket", "Sec-WebSocket-Version": "13", "Sec-WebSocket-Key": key },
    });
    req.once("upgrade", (res, socket, head) => {
      if (res.headers["sec-websocket-accept"] !== accept || res.headers["sec-websocket-extensions"]) {
        socket.destroy();
        return reject(failed());
      }
      if (head.length) socket.unshift(head);
      resolve(socket);
    });
    req.once("response", (res) => {
      res.resume();
      reject(failed());
    });
    req.once("error", () => reject(failed()));
    req.end();
  });
}

export async function connectCdp(wsUrl: string): Promise<Cdp> {
  const socket = await upgrade(wsUrl);
  const pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  let nextId = 1;
  let open = true;

  const failAll = () => {
    open = false;
    for (const call of pending.values()) call.reject(new Error("CDP connection closed"));
    pending.clear();
  };
  const onMessage = (text: string) => {
    const msg = JSON.parse(text);
    const call = msg.id === undefined ? undefined : pending.get(msg.id);
    if (!call) return;
    pending.delete(msg.id);
    if (msg.error) call.reject(new Error(`CDP ${msg.error.message ?? "error"}`));
    else call.resolve(msg.result);
  };

  // Incoming frames (server frames are never masked). A big message arrives in many chunks: they are only joined
  // once the whole frame is in.
  let chunks: Buffer[] = [];
  let buffered = 0;
  let fragments: Buffer[] = [];
  let fragmentsBytes = 0;
  // A frame RFC 6455 says must fail the connection, or a message over the cap: drop it (failAll runs on close).
  const drop = () => {
    open = false;
    socket.destroy();
  };
  const parse = () => {
    while (open && buffered >= 2) {
      // The header (at most 10 bytes) is read from the first chunk; a short one is joined with the next.
      while (chunks.length > 1 && chunks[0].length < 10) chunks.splice(0, 2, Buffer.concat([chunks[0], chunks[1]]));
      const head = chunks[0];
      if (head.length < 2) return;
      let len = head[1] & 0x7f;
      let at = 2;
      if (len === 126) {
        if (head.length < 4) return;
        [len, at] = [head.readUInt16BE(2), 4];
      } else if (len === 127) {
        if (head.length < 10) return;
        [len, at] = [Number(head.readBigUInt64BE(2)), 10];
      }
      const [fin, opcode] = [(head[0] & 0x80) !== 0, head[0] & 0x0f];
      // Checked from the header alone, before anything is buffered: masked server frames, reserved bits (no
      // extension was agreed), anything but text/continuation/control (Chrome sends text only), a continuation with
      // no text message started, a new text message inside one, and the size cap.
      const control = opcode >= OP_CLOSE;
      if (head[1] & 0x80 || head[0] & 0x70 || ![OP_CONTINUATION, OP_TEXT, OP_CLOSE, OP_PING, OP_PONG].includes(opcode)
        || (control && (!fin || len > 125)) || (opcode === OP_CONTINUATION) !== (fragments.length > 0) && !control
        || (!control && fragmentsBytes + len > MAX_MESSAGE_BYTES)) return drop();
      if (buffered < at + len) return;
      const all = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, buffered);
      const payload = all.subarray(at, at + len);
      // Copied, so a few leftover bytes do not keep a large joined buffer alive.
      const rest = Buffer.from(all.subarray(at + len));
      [chunks, buffered] = [rest.length ? [rest] : [], rest.length];
      if (opcode === OP_PING) socket.write(frame(OP_PONG, payload));
      else if (opcode === OP_CLOSE) {
        socket.end(frame(OP_CLOSE, payload.subarray(0, 2)));
        failAll();
      } else if (opcode !== OP_PONG) {
        fragments.push(payload);
        fragmentsBytes += len;
        if (fin) {
          const message = Buffer.concat(fragments);
          [fragments, fragmentsBytes] = [[], 0];
          try {
            onMessage(message.toString("utf8"));
          } catch {
            return drop(); // not JSON, or too long for a string: never thrown out of the socket listener
          }
        }
      }
    }
  };
  socket.on("data", (chunk: Buffer) => {
    chunks.push(chunk);
    buffered += chunk.length;
    parse();
  });
  socket.on("close", failAll);
  socket.on("error", failAll);

  return {
    send(method, params = {}, sessionId) {
      if (!open) return Promise.reject(new Error("CDP connection closed"));
      const id = nextId++;
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        socket.write(frame(OP_TEXT, Buffer.from(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }))));
      });
    },
    close() {
      if (open) socket.end(frame(OP_CLOSE, Buffer.alloc(0)));
      socket.destroy();
      failAll();
    },
  };
}
