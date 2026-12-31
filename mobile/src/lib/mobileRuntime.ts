import './p2p/polyfillCrypto';
import { getRandomValues as expoGetRandomValues } from 'expo-crypto';
import { RTCPeerConnection, registerGlobals } from 'react-native-webrtc';
import { setRandomBytesProvider } from './p2p/shared/crypto';
import { P2PTunnelClient, type MinimalPeerConnection, type P2PTransportMode, type PeerConnectionFactory } from './p2p/P2PTunnelClient';
export { createTunnelFetch } from './p2p/tunnelFetch';

let runtimeInitialized = false;

export function ensureP2PRuntime(): void {
  if (runtimeInitialized) return;
  runtimeInitialized = true;
  const fill = (length: number): Uint8Array => {
    const out = new Uint8Array(length);
    expoGetRandomValues(out);
    return out;
  };
  setRandomBytesProvider(fill);
  const g = globalThis as unknown as { crypto?: { getRandomValues?: (a: Uint8Array) => Uint8Array } };
  if (!g.crypto) {
    (g as { crypto: unknown }).crypto = {};
  }
  const cryptoObj = g.crypto as { getRandomValues: (a: Uint8Array) => Uint8Array };
  cryptoObj.getRandomValues = (arr: Uint8Array) => {
    arr.set(fill(arr.length));
    return arr;
  };
  try { registerGlobals(); } catch { /* already registered */ }
}

const rnPeerConnectionFactory: PeerConnectionFactory = (config) => {
  return new RTCPeerConnection(config as never) as unknown as MinimalPeerConnection;
};

export function createP2PClient(opts: {
  linkSecret: string;
  onStatus?: (mode: P2PTransportMode, detail: string) => void;
}): P2PTunnelClient {
  ensureP2PRuntime();
  return new P2PTunnelClient({
    linkSecret: opts.linkSecret,
    peerConnectionFactory: rnPeerConnectionFactory,
    ...(opts.onStatus ? { onStatus: opts.onStatus } : {}),
  });
}
