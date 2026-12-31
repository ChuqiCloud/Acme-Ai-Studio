/**
 * Minimal MQTT 3.1.1 client over standard WebSocket (subprotocol 'mqtt').
 * Zero external dependencies: runs in Node 24 (global WebSocket) and React Native.
 * Used for P2P signaling and end-to-end-encrypted relay fallback; relay payloads are
 * already encrypted by crypto.ts and chunked into small packets here.
 */

export interface MqttSocketLike {
  send(data: Uint8Array | string): void;
  close(): void;
  binaryType?: string;
  onopen: (() => void) | null;
  onclose: ((ev?: unknown) => void) | null;
  onerror: ((ev?: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
}

export const DEFAULT_MQTT_BROKERS = [
  'wss://broker.emqx.io:8084/mqtt',
  'wss://broker.hivemq.com:8884/mqtt',
];

export function encodeRemainingLength(length: number): Uint8Array {
  if (!Number.isInteger(length) || length < 0 || length > 268435455) throw new Error('Invalid MQTT remaining length: ' + length);
  const out: number[] = [];
  let x = length;
  do {
    let byte = x % 128;
    x = Math.floor(x / 128);
    if (x > 0) byte |= 0x80;
    out.push(byte);
  } while (x > 0);
  return Uint8Array.from(out);
}

export function decodeRemainingLength(buf: Uint8Array, offset: number): { value: number; next: number } | null {
  let multiplier = 1;
  let value = 0;
  let pos = offset;
  for (let i = 0; i < 4; i++) {
    if (pos >= buf.length) return null;
    const byte = buf[pos++]!;
    value += (byte & 0x7f) * multiplier;
    if ((byte & 0x80) === 0) return { value, next: pos };
    multiplier *= 128;
  }
  throw new Error('Malformed MQTT remaining length');
}

export function encodeMqttString(value: string): Uint8Array {
  const bytes = new TextEncoder().encode(value);
  const out = new Uint8Array(2 + bytes.length);
  out[0] = (bytes.length >> 8) & 0xff;
  out[1] = bytes.length & 0xff;
  out.set(bytes, 2);
  return out;
}

export function concatBytes(parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, p) => sum + p.length, 0);
  const out = new Uint8Array(total);
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

function packet(typeAndFlags: number, payload: Uint8Array): Uint8Array {
  return concatBytes([Uint8Array.of(typeAndFlags), encodeRemainingLength(payload.length), payload]);
}

export function buildConnectPacket(clientId: string, keepAliveSec = 45): Uint8Array {
  const variableHeader = concatBytes([
    encodeMqttString('MQTT'),
    Uint8Array.of(4, 0x02, (keepAliveSec >> 8) & 0xff, keepAliveSec & 0xff),
  ]);
  return packet(0x10, concatBytes([variableHeader, encodeMqttString(clientId)]));
}

export function buildSubscribePacket(packetId: number, topic: string): Uint8Array {
  return packet(0x82, concatBytes([
    Uint8Array.of((packetId >> 8) & 0xff, packetId & 0xff),
    encodeMqttString(topic),
    Uint8Array.of(0),
  ]));
}

export function buildPublishPacket(topic: string, body: Uint8Array): Uint8Array {
  return packet(0x30, concatBytes([encodeMqttString(topic), body]));
}

export function buildPingReqPacket(): Uint8Array {
  return Uint8Array.of(0xc0, 0x00);
}

export type IncomingMqttEvent =
  | { kind: 'connack'; ok: boolean }
  | { kind: 'suback' }
  | { kind: 'publish'; topic: string; payload: Uint8Array }
  | { kind: 'pingresp' };

export function parseMqttStream(buffer: Uint8Array): { events: IncomingMqttEvent[]; rest: Uint8Array } {
  const events: IncomingMqttEvent[] = [];
  let pos = 0;
  while (pos < buffer.length) {
    const decoded = decodeRemainingLength(buffer, pos + 1);
    if (decoded === null) break;
    const end = decoded.next + decoded.value;
    if (end > buffer.length) break;
    const type = buffer[pos]! >> 4;
    const body = buffer.subarray(decoded.next, end);
    if (type === 2) {
      events.push({ kind: 'connack', ok: body.length >= 2 && body[1] === 0 });
    } else if (type === 9) {
      events.push({ kind: 'suback' });
    } else if (type === 3) {
      const tLen = (body[0]! << 8) | body[1]!;
      const topic = new TextDecoder().decode(body.subarray(2, 2 + tLen));
      events.push({ kind: 'publish', topic, payload: body.slice(2 + tLen) });
    } else if (type === 13) {
      events.push({ kind: 'pingresp' });
    }
    pos = end;
  }
  return { events, rest: new Uint8Array(Uint8Array.from(buffer.subarray(pos)).buffer) };
}

/**
 * Chunks a binary payload so every MQTT packet stays well below broker packet-size caps.
 * Header: 12 bytes = magic(2 'M1') + messageId(4 hex bytes as u32) + partIndex(uint16) + totalParts(uint16).
 */
export const CHUNK_PAYLOAD_BYTES = 16 * 1024;

export function encodeChunkedFrames(messageId: number, payload: Uint8Array, maxChunk = CHUNK_PAYLOAD_BYTES): Uint8Array[] {
  const total = Math.max(1, Math.ceil(payload.length / maxChunk));
  const HEADER = 10;
  const out: Uint8Array[] = [];
  for (let i = 0; i < total; i++) {
    const slice = payload.subarray(i * maxChunk, (i + 1) * maxChunk);
    const frame = new Uint8Array(HEADER + slice.length);
    frame[0] = 0x4d; frame[1] = 0x31;
    frame[2] = (messageId >>> 24) & 0xff; frame[3] = (messageId >>> 16) & 0xff;
    frame[4] = (messageId >>> 8) & 0xff; frame[5] = messageId & 0xff;
    frame[6] = (i >> 8) & 0xff; frame[7] = i & 0xff;
    frame[8] = (total >> 8) & 0xff; frame[9] = total & 0xff;
    frame.set(slice, HEADER);
    out.push(frame);
  }
  return out;
}

export class ChunkReassembler {
  private readonly partial = new Map<string, { parts: Array<Uint8Array | undefined>; received: number; timer: ReturnType<typeof setTimeout> }>();

  feed(frame: Uint8Array, keyPrefix = ''): Uint8Array | null {
    if (frame.length < 10 || frame[0] !== 0x4d || frame[1] !== 0x31) return null;
    const msgId = ((frame[2]! << 24) | (frame[3]! << 16) | (frame[4]! << 8) | frame[5]!) >>> 0;
    const index = (frame[6]! << 8) | frame[7]!;
    const total = (frame[8]! << 8) | frame[9]!;
    if (total === 0 || index >= total) return null;
    const key = keyPrefix + ':' + msgId;
    let entry = this.partial.get(key);
    if (!entry) {
      const parts: Array<Uint8Array | undefined> = new Array(total).fill(undefined);
      const timer = setTimeout(() => { this.partial.delete(key); }, 30_000);
      entry = { parts, received: 0, timer };
      this.partial.set(key, entry);
    }
    if (entry.parts[index] === undefined) {
      entry.parts[index] = frame.slice(10);
      entry.received += 1;
    }
    if (entry.received === total) {
      clearTimeout(entry.timer);
      this.partial.delete(key);
      return concatBytes(entry.parts as Uint8Array[]);
    }
    return null;
  }

  clear(): void {
    for (const e of this.partial.values()) clearTimeout(e.timer);
    this.partial.clear();
  }
}

export interface MqttBrokerClient {
  subscribe(topic: string): Promise<void>;
  publish(topic: string, payload: Uint8Array): void;
  publishLarge(topic: string, payload: Uint8Array): void;
  close(): void;
}

export async function createMqttBrokerClient(opts: {
  brokers?: string[];
  onMessage(topic: string, payload: Uint8Array): void;
  onStatus?(status: 'connecting' | 'online' | 'offline'): void;
}): Promise<MqttBrokerClient> {
  const brokers = opts.brokers && opts.brokers.length > 0 ? opts.brokers : DEFAULT_MQTT_BROKERS;
  let ws: MqttSocketLike | null = null;
  let closed = false;
  let packetIdSeq = 1;
  let msgIdSeq = Math.floor(Math.random() * 0x7fffffff);
  const pendingSubs = new Map<number, { resolve(): void; reject(e: Error): void }>();
  const topics = new Set<string>();
  const reassembler = new ChunkReassembler();

  const connectOnce = (url: string): Promise<MqttSocketLike> => {
    return new Promise((resolve, reject) => {
      const sock = new WebSocket(url, ['mqtt']) as unknown as MqttSocketLike;
      sock.binaryType = 'arraybuffer';
      let buf: Uint8Array = new Uint8Array(0);
      const timer = setTimeout(() => {
        try { sock.close(); } catch { /* ignore */ }
        reject(new Error('MQTT connect timeout: ' + url));
      }, 8000);
      sock.onopen = () => {
        const rnd = new Uint8Array(8);
      const c = (globalThis as unknown as { crypto?: { getRandomValues(a: Uint8Array): Uint8Array } }).crypto;
      if (c && c.getRandomValues) c.getRandomValues(rnd);
      else for (let i = 0; i < rnd.length; i++) rnd[i] = (Date.now() + i * 131) & 0xff;
      sock.send(buildConnectPacket('acme-' + Array.from(rnd).map((b) => b.toString(16).padStart(2, '0')).join(''), 45));
      };
      sock.onmessage = (ev) => {
        let bytes: Uint8Array;
        if (ev.data instanceof Uint8Array) bytes = new Uint8Array(new Uint8Array(ev.data).buffer);
        else if (ev.data instanceof ArrayBuffer) bytes = new Uint8Array(ev.data);
        else return;
        buf = concatBytes([buf, bytes]);
        const parsed = parseMqttStream(buf);
        buf = parsed.rest;
        if (typeof process !== 'undefined' && process.env && process.env.ACME_P2P_DEBUG === '1') {
          console.error('[mqtt-client] events', parsed.events.map((x) => x.kind + (x.kind === 'publish' ? ':' + x.topic + ':' + x.payload.length : '')).join(','));
        }
        for (const e of parsed.events) {
          if (e.kind === 'connack') {
            clearTimeout(timer);
            if (e.ok) resolve(sock);
            else { try { sock.close(); } catch { /* ignore */ } reject(new Error('MQTT CONNACK refused')); }
          } else if (e.kind === 'suback') {
            const firstKey = pendingSubs.keys().next().value;
            if (firstKey !== undefined) {
              pendingSubs.get(firstKey)?.resolve();
              pendingSubs.delete(firstKey);
            }
          } else if (e.kind === 'publish') {
            const whole = reassembler.feed(e.payload, e.topic);
            if (whole !== null) opts.onMessage(e.topic, whole);
          }
        }
      };
      sock.onerror = () => {
        clearTimeout(timer);
        reject(new Error('MQTT socket error: ' + url));
      };
      sock.onclose = () => {
        clearTimeout(timer);
        for (const p of pendingSubs.values()) p.reject(new Error('MQTT connection closed'));
        pendingSubs.clear();
        reassembler.clear();
        if (!closed) opts.onStatus?.('offline');
      };
    });
  };

  async function subscribeTopic(topic: string): Promise<void> {
    if (!ws) return;
    const id = (packetIdSeq++ % 65535) || 1;
    return new Promise((resolve, reject) => {
      pendingSubs.set(id, { resolve, reject });
      try { ws!.send(buildSubscribePacket(id, topic)); }
      catch (err) { pendingSubs.delete(id); reject(err as Error); }
      setTimeout(() => {
        if (pendingSubs.has(id)) { pendingSubs.delete(id); resolve(); }
      }, 4000);
    });
  }

  async function openLoop(): Promise<void> {
    while (!closed) {
      opts.onStatus?.('connecting');
      let connected: MqttSocketLike | null = null;
      for (const url of brokers) {
        try {
          connected = await connectOnce(url);
          break;
        } catch { /* try next broker */ }
      }
      if (closed) { if (connected) try { connected.close(); } catch { /* ignore */ } return; }
      if (!connected) {
        await new Promise((r) => setTimeout(r, 4000));
        continue;
      }
      ws = connected;
      opts.onStatus?.('online');
      for (const t of topics) {
        try { await subscribeTopic(t); } catch { break; }
      }
      const pingTimer = setInterval(() => {
        try { ws?.send(buildPingReqPacket()); } catch { /* ignore */ }
      }, 20_000);
      await new Promise<void>((resolve) => {
        const prevClose = ws!.onclose;
        ws!.onclose = (ev) => { clearInterval(pingTimer); if (prevClose) prevClose(ev); resolve(); };
      });
      if (!closed) await new Promise((r) => setTimeout(r, 2000));
    }
  }

  void openLoop();

  return {
    async subscribe(topic: string): Promise<void> {
      topics.add(topic);
      if (ws) await subscribeTopic(topic);
    },
    publish(topic: string, payload: Uint8Array): void {
      if (!ws) throw new Error('MQTT signaling channel is offline');
      const target = ws;
      const msgId = (msgIdSeq++ % 0xffffffff);
      const frames = encodeChunkedFrames(msgId, payload);
      try {
        for (const f of frames) target.send(buildPublishPacket(topic, f));
      } catch {
        try { target.close(); } catch { /* ignore */ }
        throw new Error('MQTT socket write failed');
      }
    },
    publishLarge(topic: string, payload: Uint8Array): void {
      if (!ws) throw new Error('MQTT relay channel is offline');
      const target = ws;
      const msgId = (msgIdSeq++ % 0xffffffff);
      const frames = encodeChunkedFrames(msgId, payload);
      frames.forEach((f, idx) => {
        if (idx < 16) {
          try { target.send(buildPublishPacket(topic, f)); } catch { try { target.close(); } catch { /* ignore */ } }
        } else {
          setTimeout(() => { try { if (!closed) target.send(buildPublishPacket(topic, f)); } catch { /* ignore */ } }, (idx - 15) * 4);
        }
      });
    },
    close(): void {
      closed = true;
      reassembler.clear();
      if (ws) { try { ws.close(); } catch { /* ignore */ } ws = null; }
    },
  };
}

