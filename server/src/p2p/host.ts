import { RTCPeerConnection } from 'werift';
import type { RTCDataChannel } from 'werift';
import { createMqttBrokerClient, type MqttBrokerClient } from './shared/mqtt-lite.js';
import {
  linkPreKey,
  sha256Hex,
  generateTunnelKeyPair,
  deriveAuthenticatedSessionKey,
  encryptPacket,
  decryptPacket,
  encodeEncryptedEnvelope,
  decodeEncryptedEnvelope,
  bytesToBase64,
  base64ToBytes,
} from './shared/crypto.js';
import {
  encodeTunnelPayloads,
  decodeTunnelMessage,
  TunnelRequestAssembler,
} from './shared/protocol.js';

/**
 * P2P Host (runs inside the desktop's embedded server).
 *
 * Clean separation of keys & transports:
 * - Signaling (/to-host, /to-phone) is ALWAYS encrypted with preKey = SHA-256("acme-prekey:" + linkSecret).
 *   linkSecret is only shown on the PC QR code, so an MQTT broker cannot inject offers or pair.
 * - Relay data (/relay) uses an ECDH session key negotiated once via key-handshake/key-answer.
 *   WebRTC reconnects NEVER rotate this key, so relay traffic is unaffected by P2P churn.
 * - WebRTC DataChannel traffic is encrypted by WebRTC's native DTLS.
 * - Requests carry a client-generated id; in-flight + completed tables guarantee exactly-once
 *   execution on the host even if a WebRTC-timed-out request is retried over relay.
 */

export const TUNNEL_ALLOWED_PREFIXES = [
  '/health/live',
  '/health/ready',
  '/v1/auth/me',
  '/v1/auth/logout',
  '/v1/auth/pairing-codes',
  '/v1/auth/pairing/claim',
  '/v1/projects',
  '/v1/jobs/',
  '/v1/quotes/',
  '/v1/notifications',
  '/v1/conversations/',
];

export function isTunnelPathAllowed(method: string, path: string): boolean {
  const upper = method.toUpperCase();
  if (upper === 'OPTIONS' || upper === 'HEAD') return true;
  // Canonicalize dot-segments and reject encoded traversal so /v1/projects/../admin/... cannot bypass prefixes.
  let canonical = '';
  try {
    if (path.includes('\\') || /^[a-z][a-z0-9+.-]*:/i.test(path) || path.startsWith('//')) return false;
    const u = new URL(path, 'http://127.0.0.1');
    canonical = u.pathname;
  } catch {
    return false;
  }
  const lowerEnc = canonical.toLowerCase();
  if (lowerEnc.includes('%2e') || lowerEnc.includes('%2f') || lowerEnc.includes('%5c')) return false;
  const clean = canonical;
  return TUNNEL_ALLOWED_PREFIXES.some((prefix) => {
    const p = prefix.endsWith('/') ? prefix.slice(0, -1) : prefix;
    return clean === p || clean.startsWith(prefix) || clean.startsWith(p + '/');
  });
}

interface PeerSession {
  peerId: string;
  relayKey: Uint8Array;
  pc?: RTCPeerConnection;
  dc?: RTCDataChannel;
  lastSeenMs: number;
  lastHandshakeId?: string;
  lastRelayPubKey?: string;
  reqAssembler: TunnelRequestAssembler;
}

export interface P2PHostStatus {
  running: boolean;
  brokerStatus: 'connecting' | 'online' | 'offline';
  activePeers: Array<{ peerId: string; transport: 'webrtc-p2p' | 'relay-encrypted'; lastSeenSecAgo: number }>;
}

interface SignalMsg {
  kind: 'offer' | 'answer' | 'ice' | 'bye' | 'ack-key' | 'key-handshake' | 'key-answer';
  from: string;
  to?: string;
  sdp?: string;
  candidate?: unknown;
  pubKey?: string;
  handshakeId?: string;
}

export class P2PHost {
  private readonly internalPort: number;
  private mqtt: MqttBrokerClient | undefined;
  private readonly baseTopic: string;
  private readonly preKey: Uint8Array;
  private readonly linkSecret: string;
  private readonly sessions = new Map<string, PeerSession>();
  /** Host-wide in-flight dedupe keyed by peerId:requestId so cross-transport retries NEVER re-execute
   * a non-idempotent POST even if the WebRTC session is dropped and recreated mid-request. */
  private readonly inFlight = new Map<string, Promise<Uint8Array[]>>();
  private brokerStatus: 'connecting' | 'online' | 'offline' = 'connecting';
  private stopped = false;

  constructor(opts: { linkSecret: string; dataDir: string; internalPort: number; brokerUrls?: string[] }) {
    void opts.dataDir;
    this.internalPort = opts.internalPort;
    this.baseTopic = 'acme/p2p/' + sha256Hex(opts.linkSecret).slice(0, 32);
    this.linkSecret = opts.linkSecret;
    this.preKey = linkPreKey(opts.linkSecret);
    void this.boot(opts.brokerUrls);
  }

  private async boot(brokerUrls?: string[]): Promise<void> {
    try {
      this.mqtt = await createMqttBrokerClient({
        ...(brokerUrls ? { brokers: brokerUrls } : {}),
        onStatus: (s) => {
          this.brokerStatus = s;
          if (s === 'online') {
            void this.mqtt?.subscribe(this.baseTopic + '/to-host');
            void this.mqtt?.subscribe(this.baseTopic + '/relay');
          }
        },
        onMessage: (topic, payload) => this.onMqttMessage(topic, payload),
      });
      await this.mqtt.subscribe(this.baseTopic + '/to-host');
      await this.mqtt.subscribe(this.baseTopic + '/relay');
    } catch {
      this.brokerStatus = 'offline';
    }
  }

  private publishSignal(peerId: string, signal: SignalMsg): void {
    if (!this.mqtt || this.stopped) return;
    try {
      const b64 = encodeEncryptedEnvelope({ ...signal, to: peerId }, this.preKey, 'sig:host->' + peerId);
      this.mqtt.publish(this.baseTopic + '/to-phone', new TextEncoder().encode(JSON.stringify({ from: 'host', to: peerId, b64 })));
    } catch { /* offline */ }
  }

  private getOrCreateSession(peerId: string): PeerSession {
    let s = this.sessions.get(peerId);
    if (!s) {
      s = {
        peerId,
        relayKey: this.preKey, // replaced immediately upon key-handshake; preKey keeps AAD domain separate
        lastSeenMs: Date.now(),
        reqAssembler: new TunnelRequestAssembler(),
      };
      this.sessions.set(peerId, s);
    }
    s.lastSeenMs = Date.now();
    return s;
  }

  private onMqttMessage(topic: string, raw: Uint8Array): void {
    if (this.stopped) return;
    if (topic === this.baseTopic + '/relay') { this.onRelayPacket(raw); return; }
    if (topic !== this.baseTopic + '/to-host') return;
    try {
      const env = JSON.parse(new TextDecoder().decode(raw)) as { from?: string; b64?: string };
      if (!env.b64 || !env.from) return;
      const msg = decodeEncryptedEnvelope<SignalMsg>(env.b64, this.preKey, 'sig:' + env.from + '->host');
      if (!msg || msg.from !== env.from) return;
      const peerId = msg.from;
      if (msg.kind === 'ack-key') return;
      if (msg.kind === 'key-handshake') {
        const session = this.getOrCreateSession(peerId);
        if (!msg.pubKey) return;
        const hsId = msg.handshakeId ?? '';
        // Replayed handshake (client retry timer): return the SAME answer and NEVER rotate relayKey
        // while in-flight relay frames encrypted with the existing key may still be arriving.
        if (hsId && session.lastHandshakeId === hsId && session.lastRelayPubKey) {
          this.publishSignal(peerId, {
            kind: 'key-answer', from: 'host', to: peerId,
            pubKey: session.lastRelayPubKey,
            ...(hsId ? { handshakeId: hsId } : {}),
          });
          return;
        }
        const kp = generateTunnelKeyPair();
        session.relayKey = deriveAuthenticatedSessionKey(kp.secretKey, msg.pubKey, this.linkSecret);
        session.lastHandshakeId = hsId;
        session.lastRelayPubKey = kp.publicKeyBase64;
        this.publishSignal(peerId, {
          kind: 'key-answer', from: 'host', to: peerId,
          pubKey: kp.publicKeyBase64,
          ...(hsId ? { handshakeId: hsId } : {}),
        });
        return;
      }
      if (msg.kind === 'offer') {
        void this.handleOffer(msg).catch(() => undefined);
      } else if (msg.kind === 'ice' && msg.candidate) {
        const s = this.sessions.get(peerId);
        if (s?.pc) void s.pc.addIceCandidate(msg.candidate as never).catch(() => undefined);
      } else if (msg.kind === 'bye') {
        this.dropPeer(peerId);
      }
    } catch { /* ignore malformed */ }
  }

  private onRelayPacket(raw: Uint8Array): void {
    if (raw.length < 17) return;
    const tag = new TextDecoder().decode(raw.subarray(0, 16));
    for (const session of this.sessions.values()) {
      if (sha256Hex(session.peerId).slice(0, 16) !== tag) continue;
      try {
        const plain = decryptPacket(raw.subarray(16), session.relayKey, 'relay:' + session.peerId + '->host');
        session.lastSeenMs = Date.now();
        this.handleTunnelBytes(session, plain, 'relay');
      } catch { /* bad tag/decrypt */ }
      break;
    }
  }

  private sendToPeer(session: PeerSession, payload: Uint8Array, via: 'webrtc' | 'relay'): void {
    if (via === 'webrtc' && session.dc && session.dc.readyState === 'open') {
      try {
        session.dc.send(Buffer.from(payload));
        return;
      } catch { /* fall through to relay */ }
    }
    if (!this.mqtt || this.stopped) return;
    try {
      const tag = new TextEncoder().encode(sha256Hex(session.peerId).slice(0, 16));
      const enc = encryptPacket(payload, session.relayKey, 'relay:host->' + session.peerId);
      const full = new Uint8Array(tag.length + enc.length);
      full.set(tag, 0);
      full.set(enc, tag.length);
      this.mqtt.publishLarge(this.baseTopic + '/relay', full);
    } catch { /* offline relay */ }
  }

  private async handleOffer(msg: SignalMsg): Promise<void> {
    if (!msg.sdp || this.stopped) return;
    const session = this.getOrCreateSession(msg.from);
    if (session.pc) { try { session.dc?.close(); session.pc.close(); } catch { /* ignore */ } }
    const pc = new RTCPeerConnection({
      iceServers: [
        { urls: 'stun:stun.l.google.com:19302' },
        { urls: 'stun:stun.cloudflare.com:3478' },
      ],
    });
    session.pc = pc;

    pc.onicecandidate = (ev: { candidate?: unknown }) => {
      if (ev.candidate) this.publishSignal(msg.from, { kind: 'ice', from: 'host', to: msg.from, candidate: ev.candidate });
    };
    (pc as unknown as { onDataChannel: { subscribe(cb: (dc: RTCDataChannel) => void): void } }).onDataChannel.subscribe((dc) => {
      if (session.pc !== pc) return;
      this.bindDataChannel(session, dc);
    });
    pc.connectionStateChange.subscribe((state: string) => {
      if (session.pc !== pc) return;
      if (state === 'failed' || state === 'closed' || state === 'disconnected') {
        if (session.dc?.readyState !== 'open') { /* relay remains ready */ }
      }
    });

    await pc.setRemoteDescription({ type: 'offer', sdp: msg.sdp });
    if (session.pc !== pc || this.stopped) return;
    const answer = await pc.createAnswer();
    await pc.setLocalDescription(answer);
    if (session.pc !== pc || this.stopped) return;
    this.publishSignal(msg.from, { kind: 'answer', from: 'host', to: msg.from, sdp: answer.sdp, ...(msg.handshakeId ? { handshakeId: msg.handshakeId } : {}) });
  }

  private bindDataChannel(session: PeerSession, dc: RTCDataChannel): void {
    session.dc = dc;
    (dc as unknown as { binaryType?: string }).binaryType = 'nodebuffer';
    dc.onopen = () => { session.lastSeenMs = Date.now(); };
    dc.onMessage.subscribe((data) => {
      if (session.dc !== dc) return;
      session.lastSeenMs = Date.now();
      const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : new Uint8Array(data as Uint8Array);
      this.handleTunnelBytes(session, bytes, 'webrtc');
    });
  }

  private handleTunnelBytes(session: PeerSession, bytes: Uint8Array, via: 'webrtc' | 'relay'): void {
    const msg = decodeTunnelMessage(bytes);
    if (!msg) return;
    if (msg.kind === 'ping') {
      for (const o of encodeTunnelPayloads({ t: 'pong', ts: Number(msg.raw.ts ?? Date.now()) })) this.sendToPeer(session, o, via);
      return;
    }
    if (msg.kind === 'pong') return;
    if (msg.kind !== 'req' && msg.kind !== 'req-chunk') return;
    const req = session.reqAssembler.feed(msg);
    if (!req) return;
    const { id, method, path, headers, bodyBytes } = req;
    const upper = method.toUpperCase();
    if (!isTunnelPathAllowed(upper, path)) {
      this.sendJsonResponse(session, id, 403, { error: { code: 'TUNNEL_FORBIDDEN', message: 'this route is not exposed over P2P tunnel' } }, via);
      return;
    }
    const flightKey = session.peerId + ':' + id;
    let work = this.inFlight.get(flightKey);
    if (!work) {
      work = this.executeLocal(upper, path, headers, bodyBytes)
        .then((res) => encodeTunnelPayloads({
          t: 'res', id, status: res.status, headers: res.headers,
          ...(res.bodyBytes.length > 0 ? { bodyB64: bytesToBase64(res.bodyBytes) } : {}),
        }))
        .catch((err) => {
          const j = new TextEncoder().encode(JSON.stringify({ error: { code: 'TUNNEL_UPSTREAM_ERROR', message: String((err as Error).message || err) } }));
          return encodeTunnelPayloads({ t: 'res', id, status: 502, headers: { 'content-type': 'application/json' }, bodyB64: bytesToBase64(j) });
        });
      this.inFlight.set(flightKey, work);
      // Keep completed promise available for 120s so late retransmits on the other transport or a
      // recreated session get the SAME cached response without re-executing upstream billing calls.
      void work.then(() => {
        const t = setTimeout(() => { this.inFlight.delete(flightKey); }, 120_000);
        t.unref?.();
      });
    }
    void work.then((frames) => {
      for (const m of frames) this.sendToPeer(session, m, via);
    });
  }

  private sendJsonResponse(session: PeerSession, id: string, status: number, payload: unknown, via: 'webrtc' | 'relay'): void {
    const j = new TextEncoder().encode(JSON.stringify(payload));
    for (const m of encodeTunnelPayloads({ t: 'res', id, status, headers: { 'content-type': 'application/json' }, bodyB64: bytesToBase64(j) })) {
      this.sendToPeer(session, m, via);
    }
  }

  private async executeLocal(method: string, path: string, headers: Record<string, string>, body?: Uint8Array): Promise<{ status: number; headers: Record<string, string>; bodyBytes: Uint8Array }> {
    const fwdHeaders: Record<string, string> = {};
    for (const [k, v] of Object.entries(headers)) {
      const lk = k.toLowerCase();
      if (lk === 'authorization' || lk === 'accept' || lk === 'content-type' || lk === 'idempotency-key' || lk === 'x-request-id') {
        fwdHeaders[lk] = String(v);
      }
    }
    const resp = await fetch('http://127.0.0.1:' + this.internalPort + path, {
      method,
      headers: fwdHeaders,
      ...(body && body.length > 0 && method !== 'GET' && method !== 'HEAD' ? { body: Buffer.from(body) } : {}),
    });
    const buf = new Uint8Array(await resp.arrayBuffer());
    const outHeaders: Record<string, string> = {};
    const ct = resp.headers.get('content-type');
    if (ct) outHeaders['content-type'] = ct;
    return { status: resp.status, headers: outHeaders, bodyBytes: buf };
  }

  private dropPeer(peerId: string): void {
    const s = this.sessions.get(peerId);
    if (!s) return;
    try { s.dc?.close(); s.pc?.close(); } catch { /* ignore */ }
    s.reqAssembler.clear();
    this.sessions.delete(peerId);
  }

  status(): P2PHostStatus {
    return {
      running: !this.stopped,
      brokerStatus: this.brokerStatus,
      activePeers: Array.from(this.sessions.values()).map((s) => ({
        peerId: s.peerId,
        transport: s.dc?.readyState === 'open' ? 'webrtc-p2p' : 'relay-encrypted',
        lastSeenSecAgo: Math.round((Date.now() - s.lastSeenMs) / 1000),
      })),
    };
  }

  close(): void {
    this.stopped = true;
    this.inFlight.clear();
    for (const id of Array.from(this.sessions.keys())) this.dropPeer(id);
    if (this.mqtt) { this.mqtt.close(); this.mqtt = undefined; }
  }
}
