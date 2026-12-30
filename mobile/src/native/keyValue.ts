import * as SecureStore from 'expo-secure-store';
import type { KeyValueStore } from '../lib/sessionStore';

/**
 * expo-secure-store adapter (P4-03). The session token and the instance URL live in the
 * platform secure store (Keychain on iOS, Keystore-encrypted storage on Android); nothing here
 * logs a value.
 */
export const secureKeyValueStore: KeyValueStore = {
  async getItem(key: string): Promise<string | null> {
    try {
      return await SecureStore.getItemAsync(key);
    } catch {
      return null;
    }
  },
  async setItem(key: string, value: string): Promise<void> {
    await SecureStore.setItemAsync(key, value);
  },
  async deleteItem(key: string): Promise<void> {
    await SecureStore.deleteItemAsync(key);
  },
};
