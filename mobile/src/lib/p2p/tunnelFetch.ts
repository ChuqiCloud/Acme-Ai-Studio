import type { FetchLike, FetchResponseLike } from '../api';
import type { P2PTunnelClient } from './P2PTunnelClient';

export function bytesToBase64(bytes: Uint8Array): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i]!, b1 = i + 1 < bytes.length ? bytes[i + 1]! : 0, b2 = i + 2 < bytes.length ? bytes[i + 2]! : 0;
    out += alphabet.charAt(b0 >> 2) + alphabet.charAt(((b0 & 3) << 4) | (b1 >> 4));
    out += alphabet.charAt(i + 1 < bytes.length ? ((b1 & 15) << 2) | (b2 >> 6) : 64) + alphabet.charAt(i + 2 < bytes.length ? (b2 & 63) : 64);
  }
  return out;
}

/**
 * Adapts a P2PTunnelClient to the app's FetchLike interface so createApiClient, review previews,
 * upload drivers and remoteOps all run unchanged over the encrypted P2P / relay tunnel.
 */
export function createTunnelFetch(tunnel: P2PTunnelClient): FetchLike {
  return async (url: string, init): Promise<FetchResponseLike> => {
    const u = url.replace(/^https?:\/\/[^/]+/i, '');
    const path = u.startsWith('/') ? u : '/' + u;
    let bodyB64: string | undefined;
    if (init.body !== undefined) {
      if (typeof init.body === 'string') {
        bodyB64 = bytesToBase64(new TextEncoder().encode(init.body));
      } else {
        bodyB64 = bytesToBase64(init.body as unknown as Uint8Array);
      }
    }
    const res = await tunnel.request({
      method: init.method,
      path,
      headers: init.headers,
      ...(bodyB64 !== undefined ? { bodyBase64: bodyB64 } : {}),
    });
    const text = new TextDecoder().decode(res.bodyBytes);
    return {
      ok: res.status >= 200 && res.status < 300,
      status: res.status,
      headers: {
        get: (name: string) => {
          const lower = name.toLowerCase();
          for (const [k, v] of Object.entries(res.headers)) if (k.toLowerCase() === lower) return v;
          return null;
        },
      },
      async text() { return text; },
      async arrayBuffer() {
        const copy = new Uint8Array(res.bodyBytes.byteLength);
        copy.set(res.bodyBytes);
        return copy.buffer;
      },
    };
  };
}
