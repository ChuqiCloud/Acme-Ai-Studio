import { createMqttBrokerClient, type MqttBrokerClient } from './shared/mqtt-lite';
import {
  linkPreKey,
  sha256Hex,
  randomHex,
  generateTunnelKeyPair,
  deriveAuthenticatedSessionKey,
  encryptPacket,
  decryptPacket,
  encodeEncryptedEnvelope,
  decodeEncryptedEnvelope,
} from './shared/crypto';
import {
  encodeTunnelPayloads,
  decodeTunnelMessage,
  TunnelResponseAssembler,
} from './shared/protocol';

export interface MinimalDataChannel {
  readyState: string;
  binaryType?: string;
  onopen: (() => void) | null;
  onclose: (() => void) | null;
  onerror?: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  send(data: string | ArrayBuffer | ArrayBufferView): void;
  close(): void;
}

export interface MinimalPeerConnection {
  localDescription: { sdp?: string; type?: string } | null;
  iceGatheringState?: string;
  connectionState?: string;
  onicecandidate: ((ev: { candidate?: { toJSON?(): unknown } | unknown }) => void) | null;
  onconnectionstatechange?: (() => void) | null;
  oniceconnectionstatechange?: (() => void) | null;
  onicegatheringstatechange?: (() => void) | null;
  createDataChannel(label: string, init?: { ordered?: boolean }): MinimalDataChannel;
  createOffer(): Promise<{ sdp: string; type?: string }>;
  setLocalDescription(desc: { type?: string; sdp: string }): Promise<unknown>;
  setRemoteDescription(desc: { type: string; sdp: string }): Promise<unknown>;
  addIceCandidate(candidate: unknown): Promise<unknown>;
  close(): void;
}

export type PeerConnectionFactory = (config: { iceServers: Array<{ urls: string | string[] }> }) => MinimalPeerConnection;
export type P2PTransportMode = 'connecting' | 'webrtc-p2p' | 'relay-encrypted' | 'offline';

export interface P2PClientOptions {
  linkSecret: string;
  peerConnectionFactory: PeerConnectionFactory;
  brokers?: string[];
  iceServers?: Array<{ urls: string | string[] }>;
  iceTimeoutMs?: number;
  requestTimeoutMs?: number;
  onStatus?: (mode: P2PTransportMode, detail: string) => void;
}

interface PendingRequest {
  id: string;
  frames: Uint8Array[];
  resolve(res: { status: number; headers: Record<string, string>; bodyBytes: Uint8Array }): void;
  reject(err: Error): void;
  sentVia: 'webrtc' | 'relay' | 'none';
  relayRetried: boolean;
  timer: ReturnType<typeof setTimeout>;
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

export class P2PTunnelClient {
  readonly linkSecret: string;
  readonly peerId: string;
  private readonly baseTopic: string;
  private readonly preKey: Uint8Array;
  private readonly pcFactory: PeerConnectionFactory;
  private readonly brokers?: string[] | undefined;
  private readonly iceServers: Array<{ urls: string | string[] }>;
  private readonly iceTimeoutMs: number;
  private readonly requestTimeoutMs: number;
  private readonly onStatusCb?: ((mode: P2PTransportMode, detail: string) => void) | undefined;

  private mqtt: MqttBrokerClient | null = null;
  private readonly mqttReady: Promise<void>;
  private relayKey: Uint8Array | null = null;
  private relayKp = generateTunnelKeyPair();
  private relayHandshakeId = '';
  private relayHandshakeSent = false;

  private rtcKp = generateTunnelKeyPair();
  private webrtcHandshakeId = '';
  private webrtcBusy = false;
  private pc: MinimalPeerConnection | null = null;
  private dc: MinimalDataChannel | null = null;
  private transport: P2PTransportMode = 'connecting';
  private closed = false;
  private iceTimer: ReturnType<typeof setTimeout> | null = null;
  private punchingSince = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private relayKeyRetryTimer: ReturnType<typeof setTimeout> | null = null;

  private readonly assembler = new TunnelResponseAssembler();
  private readonly pending = new Map<string, PendingRequest>();
  private seq = 1;

  constructor(opts: P2PClientOptions) {
    this.linkSecret = opts.linkSecret;
    this.peerId = 'phone-' + randomHex(8);
    this.baseTopic = 'acme/p2p/' + sha256Hex(opts.linkSecret).slice(0, 32);
    this.preKey = linkPreKey(opts.linkSecret);
    this.pcFactory = opts.peerConnectionFactory;
    this.brokers = opts.brokers;
    this.iceServers = opts.iceServers ?? [
      { urls: 'stun:stun.l.google.com:19302' },
      { urls: 'stun:stun.cloudflare.com:3478' },
    ];
    this.iceTimeoutMs = opts.iceTimeoutMs ?? 10_000;
    this.requestTimeoutMs = opts.requestTimeoutMs ?? 60_000;
    this.onStatusCb = opts.onStatus;

    this.mqttReady = this.startMqtt();
  }

  private setTransport(mode: P2PTransportMode, detail: string): void {
    if (this.closed) return;
    this.transport = mode;
    this.onStatusCb?.(mode, detail);
  }

  currentTransport(): P2PTransportMode { return this.transport; }
  isDataChannelOpen(): boolean { return this.dc !== null && this.dc.readyState === 'open'; }

  private async startMqtt(): Promise<void> {
    this.mqtt = await createMqttBrokerClient({
      ...(this.brokers ? { brokers: this.brokers } : {}),
      onStatus: (s) => {
        if (s === 'online' || s === 'connecting') {
          if (s === 'online') {
            void this.mqtt?.subscribe(this.baseTopic + '/to-phone');
            void this.mqtt?.subscribe(this.baseTopic + '/relay');
          }
        } else if (s === 'offline' && !this.isDataChannelOpen()) {
          this.setTransport('offline', '网络连接中，正在重试…');
        }
      },
      onMessage: (topic, raw) => this.onMqttMessage(topic, raw),
    });
    // subscribe() stores topics for auto-resubscribe; retry sending SUBSCRIBE until connected.
    await this.mqtt.subscribe(this.baseTopic + '/to-phone');
    await this.mqtt.subscribe(this.baseTopic + '/relay');
    this.ensureRelayHandshake();
    // Start P2P punching IMMEDIATELY in parallel with relay ECDH handshake: WebRTC signaling uses
    // preKey and DataChannel uses native DTLS, so P2P does not need to wait for relayKey.
    this.startWebRtcAttempt();
  }

  private ensureRelayHandshake(): void {
    if (this.closed || this.relayKey || this.relayHandshakeSent) return;
    if (!this.mqtt) return;
    this.relayHandshakeSent = true;
    this.relayHandshakeId = randomHex(8);
    this.sendSignal({ kind: 'key-handshake', from: this.peerId, to: 'host', pubKey: this.relayKp.publicKeyBase64, handshakeId: this.relayHandshakeId });
    // Retry handshake after 3s if key-answer hasn't arrived (host might still be starting MQTT).
    this.relayKeyRetryTimer = setTimeout(() => {
      this.relayKeyRetryTimer = null;
      if (!this.closed && !this.relayKey) {
        this.relayHandshakeSent = false;
        this.ensureRelayHandshake();
      }
    }, 3500);
  }

  private onMqttMessage(topic: string, raw: Uint8Array): void {
    if (this.closed) return;
    try {
      if (topic === this.baseTopic + '/relay') {
        if (raw.length < 17 || !this.relayKey) return;
        const tag = new TextDecoder().decode(raw.subarray(0, 16));
        if (tag !== sha256Hex(this.peerId).slice(0, 16)) return;
        const plain = decryptPacket(raw.subarray(16), this.relayKey, 'relay:host->' + this.peerId);
        this.onTunnelBytes(plain);
        return;
      }
      if (topic !== this.baseTopic + '/to-phone') return;
      const env = JSON.parse(new TextDecoder().decode(raw)) as { to?: string; b64?: string };
      if (env.to !== this.peerId || !env.b64) return;
      const decoded = decodeEncryptedEnvelope<SignalMsg>(env.b64, this.preKey, 'sig:host->' + this.peerId);

      if (decoded.kind === 'key-answer' && decoded.pubKey) {
        if (decoded.handshakeId && decoded.handshakeId !== this.relayHandshakeId) return;
        this.relayKey = deriveAuthenticatedSessionKey(this.relayKp.secretKey, decoded.pubKey, this.linkSecret);
        if (this.relayKeyRetryTimer) { clearTimeout(this.relayKeyRetryTimer); this.relayKeyRetryTimer = null; }
        this.sendSignal({ kind: 'ack-key', from: this.peerId, to: 'host' });
        if (!this.isDataChannelOpen() && this.transport !== 'webrtc-p2p') {
          this.setTransport('relay-encrypted', '加密中继已就绪，正在尝试 P2P 打洞…');
        }
        if (!this.webrtcBusy && !this.isDataChannelOpen()) this.startWebRtcAttempt();
      } else if (decoded.kind === 'answer' && decoded.sdp) {
        if (decoded.handshakeId !== this.webrtcHandshakeId) return;
        if (this.pc) {
          void this.pc.setRemoteDescription({ type: 'answer', sdp: decoded.sdp }).catch(() => undefined);
        }
      } else if (decoded.kind === 'ice' && decoded.candidate && this.pc) {
        void this.pc.addIceCandidate(decoded.candidate).catch(() => undefined);
      }
    } catch { /* ignore malformed or undecryptable */ }
  }

  private startWebRtcAttempt(): void {
    if (this.closed || this.webrtcBusy || this.isDataChannelOpen()) return;
    this.webrtcBusy = true;
    this.punchingSince = Date.now();
    if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null; }
    try { this.dc?.close(); this.pc?.close(); } catch { /* ignore */ }

    this.rtcKp = generateTunnelKeyPair();
    const wsId = randomHex(8);
    this.webrtcHandshakeId = wsId;

    const pc = this.pcFactory({ iceServers: this.iceServers });
    this.pc = pc;
    const dc = pc.createDataChannel('acme-tunnel', { ordered: true });
    this.dc = dc;
    try { dc.binaryType = 'arraybuffer'; } catch { /* ignore */ }

    pc.onicecandidate = (ev) => {
      const c = ev.candidate as { toJSON?: () => unknown } | null;
      if (c) this.sendSignal({ kind: 'ice', from: this.peerId, to: 'host', candidate: typeof c.toJSON === 'function' ? c.toJSON() : c });
    };
    const onConnState = () => {
      const st = pc.connectionState;
      if (st === 'failed' || st === 'closed') {
        if (this.pc !== pc) return;
        this.punchingSince = 0;
        this.fallbackToRelay('P2P 链路断开，已自动回退加密中继');
        this.scheduleReconnect();
      }
    };
    pc.onconnectionstatechange = onConnState;
    pc.oniceconnectionstatechange = onConnState;

    dc.onopen = () => {
      if (this.closed || this.dc !== dc) return;
      this.punchingSince = 0;
      if (this.iceTimer) { clearTimeout(this.iceTimer); this.iceTimer = null; }
      this.webrtcBusy = false;
      this.setTransport('webrtc-p2p', 'P2P 点对点直连');
      // Retransmit any requests still waiting on relay so they finish fast over P2P.
      for (const p of this.pending.values()) {
        if (p.sentVia === 'relay') this.sendPendingOver(p, 'webrtc');
      }
    };
    dc.onclose = () => {
      if (this.closed || this.dc !== dc) return;
      this.fallbackToRelay('P2P 连接关闭，已自动回退加密中继');
      this.scheduleReconnect();
    };
    dc.onmessage = (ev) => {
      const bytes = this.toBytes(ev.data);
      if (bytes) this.onTunnelBytes(bytes);
    };

    if (this.transport !== 'relay-encrypted') this.setTransport('connecting', '正在尝试 P2P 打洞…');
    this.iceTimer = setTimeout(() => {
      this.iceTimer = null;
      if (!this.closed && !this.isDataChannelOpen() && this.dc === dc) {
        this.punchingSince = 0;
        this.fallbackToRelay('P2P 打洞超时，已自动回退加密中继');
        this.scheduleReconnect();
      }
    }, this.iceTimeoutMs);

    void (async () => {
      await this.mqttReady.catch(() => undefined);
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      if (pc.iceGatheringState && pc.iceGatheringState !== 'complete') {
        await new Promise<void>((r) => {
          const t = setTimeout(r, 1000);
          const prev = pc.onicegatheringstatechange;
          pc.onicegatheringstatechange = () => {
            if (prev) prev();
            if (pc.iceGatheringState === 'complete') { clearTimeout(t); r(); }
          };
        });
      }
      if (this.closed || this.pc !== pc || !pc.localDescription?.sdp) { this.webrtcBusy = false; return; }
      this.sendSignal({ kind: 'offer', from: this.peerId, to: 'host', sdp: pc.localDescription.sdp, pubKey: this.rtcKp.publicKeyBase64, handshakeId: wsId });
    })().catch(() => { this.webrtcBusy = false; });
  }

  private scheduleReconnect(): void {
    if (this.closed || this.reconnectTimer) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.webrtcBusy = false;
      if (!this.closed && !this.isDataChannelOpen()) this.startWebRtcAttempt();
    }, 15_000);
  }

  private fallbackToRelay(reason: string): void {
    if (!this.relayKey) {
      this.ensureRelayHandshake();
    }
    this.setTransport(this.relayKey ? 'relay-encrypted' : 'connecting', reason);
    for (const p of this.pending.values()) {
      if (p.sentVia === 'webrtc' && !p.relayRetried) {
        p.relayRetried = true;
        this.sendPendingOver(p, 'relay');
      }
    }
  }

  private sendSignal(obj: SignalMsg): void {
    try {
      if (!this.mqtt) return;
      const b64 = encodeEncryptedEnvelope(obj, this.preKey, 'sig:' + this.peerId + '->host');
      this.mqtt.publish(this.baseTopic + '/to-host', new TextEncoder().encode(JSON.stringify({ from: this.peerId, b64 })));
    } catch { /* offline */ }
  }

  private toBytes(data: unknown): Uint8Array | null {
    if (typeof data === 'string') return new TextEncoder().encode(data);
    if (data instanceof Uint8Array) return new Uint8Array(data);
    if (data instanceof ArrayBuffer) return new Uint8Array(data);
    const anyData = data as { arrayBuffer?: () => Promise<ArrayBuffer> };
    if (anyData && typeof anyData.arrayBuffer === 'function') {
      void anyData.arrayBuffer().then((buf) => this.onTunnelBytes(new Uint8Array(buf)));
    }
    return null;
  }

  private onTunnelBytes(bytes: Uint8Array): void {
    const msg = decodeTunnelMessage(bytes);
    if (!msg) return;
    const done = this.assembler.feed(msg);
    if (!done) return;
    const p = this.pending.get(done.id);
    if (!p) return; // duplicate/late response for already-completed id -> ignore
    clearTimeout(p.timer);
    this.pending.delete(done.id);
    p.resolve({ status: done.status, headers: done.headers, bodyBytes: done.bodyBytes });
  }

  private sendPendingOver(p: PendingRequest, via: 'webrtc' | 'relay'): void {
    p.sentVia = via;
    try {
      if (via === 'webrtc' && this.dc && this.dc.readyState === 'open') {
        for (const f of p.frames) {
          const ab = new ArrayBuffer(f.byteLength);
          new Uint8Array(ab).set(f);
          this.dc.send(ab);
        }
      } else if (via === 'relay') {
        if (!this.relayKey || !this.mqtt) throw new Error('加密中继尚未握手完成，正在连接…');
        const tag = new TextEncoder().encode(sha256Hex(this.peerId).slice(0, 16));
        for (let i = 0; i < p.frames.length; i++) {
          const f = p.frames[i]!;
          const enc = encryptPacket(f, this.relayKey, 'relay:' + this.peerId + '->host');
          const full = new Uint8Array(tag.length + enc.length);
          full.set(tag, 0);
          full.set(enc, tag.length);
          if (i < 8) this.mqtt.publishLarge(this.baseTopic + '/relay', full);
          else setTimeout(() => { if (!this.closed) try { this.mqtt?.publishLarge(this.baseTopic + '/relay', full); } catch { /* ignore */ } }, (i - 7) * 6);
        }
      } else {
        throw new Error('当前通道不可用');
      }
    } catch (err) {
      if (via === 'webrtc') {
        p.relayRetried = true;
        try { this.sendPendingOver(p, 'relay'); return; } catch (e2) {
          clearTimeout(p.timer);
          this.pending.delete(p.id);
          p.reject(e2 as Error);
          return;
        }
      }
      // If relay key isn't ready yet, retry once in 2s rather than failing immediately on first click
      if ((err as Error).message.includes('尚未握手完成')) {
        setTimeout(() => {
          if (!this.pending.has(p.id)) return;
          try { this.sendPendingOver(p, 'relay'); } catch (e2) {
            clearTimeout(p.timer);
            this.pending.delete(p.id);
            p.reject(e2 as Error);
          }
        }, 2200);
        return;
      }
      clearTimeout(p.timer);
      this.pending.delete(p.id);
      p.reject(err as Error);
    }
  }

  private async awaitPunchWindowIfActive(): Promise<void> {
    if (this.isDataChannelOpen()) return;
    if (this.punchingSince === 0) return;
    const remaining = this.iceTimeoutMs - (Date.now() - this.punchingSince);
    if (remaining <= 150) return;
    const deadline = Date.now() + Math.min(remaining, 9500);
    await new Promise<void>((resolve) => {
      const check = () => {
        if (this.closed || this.isDataChannelOpen() || this.punchingSince === 0 || Date.now() >= deadline) {
          resolve();
          return;
        }
        setTimeout(check, 120);
      };
      check();
    });
  }

  async request(input: {
    method?: string;
    path: string;
    headers?: Record<string, string>;
    bodyBase64?: string;
  }): Promise<{ status: number; headers: Record<string, string>; bodyBytes: Uint8Array }> {
    if (this.closed) throw new Error('P2P client closed');
    await this.mqttReady;
    // P2P-first policy: if a WebRTC punch is actively running and still inside its window, give
    // it a chance to connect before sending over the relay fallback.
    await this.awaitPunchWindowIfActive();
    const id = 'r-' + randomHex(10) + '-' + (this.seq++);
    const msg = {
      t: 'req',
      id,
      method: (input.method ?? 'GET').toUpperCase(),
      path: input.path,
      headers: input.headers ?? {},
      ...(input.bodyBase64 ? { bodyB64: input.bodyBase64 } : {}),
    };
    const frames = encodeTunnelPayloads(msg as never);

    return new Promise((resolve, reject) => {
      const armTimer = (ms: number) => setTimeout(() => {
        const p = this.pending.get(id);
        if (!p) return;
        if (p.sentVia === 'webrtc' && !p.relayRetried) {
          // Mid-request P2P stall -> try relay before giving up. Host dedupes by request id.
          p.relayRetried = true;
          p.timer = armTimer(Math.min(this.requestTimeoutMs, 45_000));
          try { this.sendPendingOver(p, 'relay'); } catch { /* handled inside */ }
        } else {
          clearTimeout(p.timer);
          this.pending.delete(id);
          reject(new Error('隧道请求超时（请确认电脑端 Acme AI Studio 正在运行且已联网）'));
        }
      }, ms);

      const timer = armTimer(this.requestTimeoutMs);
      const p: PendingRequest = { id, frames, resolve, reject, sentVia: 'none', relayRetried: false, timer };
      this.pending.set(id, p);
      const via = this.isDataChannelOpen() ? 'webrtc' : 'relay';
      this.sendPendingOver(p, via);
    });
  }

  close(): void {
    this.closed = true;
    if (this.iceTimer) clearTimeout(this.iceTimer);
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    if (this.relayKeyRetryTimer) clearTimeout(this.relayKeyRetryTimer);
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(new Error('P2P client closed'));
    }
    this.pending.clear();
    this.assembler.clear();
    try { this.dc?.close(); this.pc?.close(); } catch { /* ignore */ }
    this.mqtt?.close();
  }
}
