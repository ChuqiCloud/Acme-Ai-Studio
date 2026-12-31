/**
 * Hermes CSPRNG polyfill — MUST be imported before any @noble/* module is evaluated.
 *
 * Hermes on React Native does not define globalThis.crypto.getRandomValues. Libraries such as
 * @noble/hashes and @noble/ciphers capture `globalThis.crypto` into a module-level constant at
 * import time, so assigning globalThis.crypto later in App startup is too late. Installing it in
 * the first side-effect import of index.ts guarantees every module sees it from the start.
 */
import { getRandomValues as expoGetRandomValues } from 'expo-crypto';

const g = globalThis as unknown as {
  crypto?: { getRandomValues?: (arr: Uint8Array) => Uint8Array } & Record<string, unknown>;
};

const nativeGetRandomValues = (arr: Uint8Array): Uint8Array => expoGetRandomValues(arr);

if (!g.crypto) {
  (g as { crypto: unknown }).crypto = { getRandomValues: nativeGetRandomValues };
} else {
  const existing = g.crypto as { getRandomValues?: (arr: Uint8Array) => Uint8Array } & Record<string, unknown>;
  try {
    Object.defineProperty(existing, 'getRandomValues', {
      value: nativeGetRandomValues,
      configurable: true,
      writable: true,
    });
  } catch {
    existing.getRandomValues = nativeGetRandomValues;
  }
}

export {};
