/**
 * Encrypted tunnel message framing and correlation shared by desktop host and phone client.
 * Works identically over WebRTC DataChannel and over the MQTT relay fallback.
 *
 * Both directions slice bodies larger than TUNNEL_BODY_SLICE_BYTES into ordered chunks so a
 * multi-megabyte photo upload or MP4 download never produces an oversized frame on either
 * WebRTC DataChannel or MQTT.
 */

export type TunnelPayload =
  | { t: 'req'; id: string; method: string; path: string; headers: Record<string, string>; bodyB64?: string }
  | { t: 'res'; id: string; status: number; headers: Record<string, string>; bodyB64?: string }
  | { t: 'res_chunk'; id: string; seq: number; last: boolean; dataB64: string }
  | { t: 'ping'; ts: number }
  | { t: 'pong'; ts: number };

/** Raw bytes per slice (~21.8 KiB base64; every JSON frame stays ~24 KiB). */
export const TUNNEL_BODY_SLICE_BYTES = 16 * 1024;

function base64ToBytesSafe(b64: string): Uint8Array {
  const g = globalThis as unknown as { Buffer?: { from(s: string, e: string): Uint8Array } };
  if (g.Buffer) return new Uint8Array(g.Buffer.from(b64, 'base64'));
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function bytesToBase64Safe(b: Uint8Array): string {
  const g = globalThis as unknown as { Buffer?: { from(a: Uint8Array): { toString(e: string): string } } };
  if (g.Buffer) return g.Buffer.from(b).toString('base64');
  let s = '';
  for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i]!);
  return btoa(s);
}

function encodeBodyFrames(base: Record<string, unknown>, kind: 'req' | 'res', bodyB64: string | undefined): Uint8Array[] {
  const raw = bodyB64 ? base64ToBytesSafe(bodyB64) : new Uint8Array(0);
  const enc = (o: unknown) => new TextEncoder().encode(JSON.stringify(o));
  if (raw.length <= TUNNEL_BODY_SLICE_BYTES) {
    const single: Record<string, unknown> = { ...base, t: kind };
    if (bodyB64 && bodyB64.length > 0) single.bodyB64 = bodyB64;
    return [enc(single)];
  }
  const total = Math.ceil(raw.length / TUNNEL_BODY_SLICE_BYTES);
  const out: Uint8Array[] = [];
  for (let seq = 0; seq < total; seq++) {
    const slice = raw.subarray(seq * TUNNEL_BODY_SLICE_BYTES, (seq + 1) * TUNNEL_BODY_SLICE_BYTES);
    out.push(enc({
      t: kind + '_chunk',
      ...(kind === 'res' && seq === 0 ? { status: base.status, headers: base.headers } : {}),
      ...(kind === 'req' && seq === 0 ? { method: base.method, path: base.path, headers: base.headers } : {}),
      id: base.id,
      seq,
      last: seq === total - 1,
      dataB64: bytesToBase64Safe(slice),
    }));
  }
  return out;
}

export function encodeTunnelPayloads(msg: TunnelPayload): Uint8Array[] {
  if (msg.t === 'res') {
    return encodeBodyFrames({ id: msg.id, status: msg.status, headers: msg.headers }, 'res', msg.bodyB64);
  }
  if (msg.t === 'req') {
    return encodeBodyFrames({ id: msg.id, method: msg.method, path: msg.path, headers: msg.headers }, 'req', msg.bodyB64);
  }
  return [new TextEncoder().encode(JSON.stringify(msg))];
}

export interface ParsedTunnelMessage {
  kind: 'req' | 'req-chunk' | 'res-part' | 'res-chunk' | 'ping' | 'pong';
  raw: Record<string, unknown>;
}

export function decodeTunnelMessage(bytes: Uint8Array): ParsedTunnelMessage | null {
  try {
    const raw = JSON.parse(new TextDecoder().decode(bytes)) as Record<string, unknown>;
    if (!raw || typeof raw !== 'object') return null;
    if (raw.t === 'req_chunk') return { kind: 'req-chunk', raw };
    if (raw.t === 'res_chunk') return { kind: 'res-chunk', raw };
    if (raw.t === 'req' || raw.t === 'ping' || raw.t === 'pong' || raw.t === 'res') {
      return { kind: raw.t === 'res' ? 'res-part' : raw.t, raw };
    }
    return null;
  } catch {
    return null;
  }
}

interface AssembleEntry {
  status: number;
  headers: Record<string, string>;
  method: string;
  path: string;
  chunks: Array<Uint8Array | undefined>;
  received: number;
  total: number;
  nextSeq: number;
  timer: ReturnType<typeof setTimeout>;
}

abstract class BaseChunkAssembler {
  protected readonly open = new Map<string, AssembleEntry>();
  protected readonly completed = new Map<string, number>();

  protected rememberCompleted(id: string): void {
    this.completed.set(id, Date.now());
    if (this.completed.size > 2000) {
      const cutoff = Date.now() - 120_000;
      for (const [k, ts] of this.completed) if (ts < cutoff) this.completed.delete(k);
    }
  }

  protected acceptPart(
    id: string,
    seqRaw: unknown,
    lastRaw: unknown,
    dataB64: unknown,
    meta: { status?: number | undefined; headers?: Record<string, string> | undefined; method?: string | undefined; path?: string | undefined },
  ): { complete: boolean; entry?: AssembleEntry } {
    if (!id || this.completed.has(id)) return { complete: false };
    const chunk = dataB64 ? base64ToBytesSafe(String(dataB64)) : new Uint8Array(0);
    const seq = typeof seqRaw === 'number' ? seqRaw : 0;
    const last = lastRaw === true;
    let entry = this.open.get(id);
    if (!entry) {
      const timer = setTimeout(() => { this.open.delete(id); }, 120_000);
      entry = {
        status: Number(meta.status ?? 200),
        headers: meta.headers ?? {},
        method: String(meta.method ?? 'GET'),
        path: String(meta.path ?? '/'),
        chunks: [],
        received: 0,
        total: 0,
        nextSeq: 0,
        timer,
      };
      this.open.set(id, entry);
    }
    if (seq !== entry.nextSeq) return { complete: false };
    entry.chunks.push(chunk);
    entry.received += 1;
    entry.nextSeq += 1;
    if (!last) return { complete: false };
    clearTimeout(entry.timer);
    this.open.delete(id);
    this.rememberCompleted(id);
    return { complete: true, entry };
  }

  protected joinBytes(entry: AssembleEntry): Uint8Array {
    const size = entry.chunks.reduce((s, c) => s + (c ? c.length : 0), 0);
    const bodyBytes = new Uint8Array(size);
    let offset = 0;
    for (const c of entry.chunks) {
      if (c) { bodyBytes.set(c, offset); offset += c.length; }
    }
    return bodyBytes;
  }

  clear(): void {
    for (const e of this.open.values()) clearTimeout(e.timer);
    this.open.clear();
    this.completed.clear();
  }
}

export class TunnelRequestAssembler extends BaseChunkAssembler {
  feed(msg: ParsedTunnelMessage): { id: string; method: string; path: string; headers: Record<string, string>; bodyBytes: Uint8Array } | null {
    if (msg.kind !== 'req' && msg.kind !== 'req-chunk') return null;
    const raw = msg.raw;
    const id = String(raw.id ?? '');
    if (!id) return null;
    if (msg.kind === 'req') {
      if (this.completed.has(id)) return null;
      this.rememberCompleted(id);
      return {
        id,
        method: String(raw.method ?? 'GET'),
        path: String(raw.path ?? '/'),
        headers: (raw.headers as Record<string, string>) ?? {},
        bodyBytes: raw.bodyB64 ? base64ToBytesSafe(String(raw.bodyB64)) : new Uint8Array(0),
      };
    }
    const r = this.acceptPart(id, raw.seq, raw.last, raw.dataB64, {
      method: raw.method as string | undefined,
      path: raw.path as string | undefined,
      headers: raw.headers as Record<string, string> | undefined,
    });
    if (!r.complete || !r.entry) return null;
    const e = r.entry;
    return { id, method: e.method, path: e.path, headers: e.headers, bodyBytes: this.joinBytes(e) };
  }
}

export class TunnelResponseAssembler extends BaseChunkAssembler {
  feed(msg: ParsedTunnelMessage): { id: string; status: number; headers: Record<string, string>; bodyBytes: Uint8Array } | null {
    if (msg.kind !== 'res-part' && msg.kind !== 'res-chunk') return null;
    const raw = msg.raw;
    const id = String(raw.id ?? '');
    if (!id) return null;
    if (raw.t === 'res') {
      if (this.completed.has(id)) return null;
      this.rememberCompleted(id);
      return {
        id,
        status: Number(raw.status ?? 200),
        headers: (raw.headers as Record<string, string>) ?? {},
        bodyBytes: raw.bodyB64 ? base64ToBytesSafe(String(raw.bodyB64)) : new Uint8Array(0),
      };
    }
    const r = this.acceptPart(id, raw.seq, raw.last, raw.dataB64, {
      status: Number(raw.status ?? 200),
      headers: raw.headers as Record<string, string> | undefined,
    });
    if (!r.complete || !r.entry) return null;
    const e = r.entry;
    return { id, status: e.status, headers: e.headers, bodyBytes: this.joinBytes(e) };
  }
}
