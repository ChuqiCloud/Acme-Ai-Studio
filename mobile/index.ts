// Must be the FIRST import: Hermes has no globalThis.crypto.getRandomValues by default, and
// @noble/* caches globalThis.crypto at module evaluation time.
import './src/lib/p2p/polyfillCrypto';
import { registerRootComponent } from 'expo';

import App from './App';

// registerRootComponent registers the root component and sets up the Expo runtime for
// Expo Go and native builds alike.
registerRootComponent(App);
