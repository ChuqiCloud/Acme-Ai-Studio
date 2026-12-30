import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

/**
 * Release hardening: the Android/iOS application ID and the topbar safe-area container must not
 * regress back to React Native's built-in SafeAreaView (which is a no-op on Android and lets the
 * topbar overlap the status bar clock/notch area).
 */
const root = new URL('../../', import.meta.url);

test('Release mobile identity: applicationId and bundleIdentifier are com.mryunqi.acmeaistudio', () => {
  const appJson = JSON.parse(readFileSync(new URL('app.json', root), 'utf8'));
  assert.equal(appJson.expo.android.package, 'com.mryunqi.acmeaistudio');
  assert.equal(appJson.expo.ios.bundleIdentifier, 'com.mryunqi.acmeaistudio');
  assert.match(appJson.expo.version, /^\d+\.\d+\.\d+$/);
  assert.equal(Number.isInteger(appJson.expo.android.versionCode), true);
});

test('Release topbar safe area: App.tsx uses safe-area-context SafeAreaView and light status bar over dark bg', () => {
  const appTsx = readFileSync(new URL('App.tsx', root), 'utf8');
  const rnImport = appTsx.match(/import \{[^}]*\} from 'react-native';/)?.[0] ?? '';
  assert.doesNotMatch(rnImport, /\bSafeAreaView\b/, 'must not import SafeAreaView from react-native');
  assert.doesNotMatch(rnImport, /\bStatusBar\b/, 'StatusBar comes from expo-status-bar');
  assert.match(appTsx, /import \{ SafeAreaProvider, SafeAreaView, initialWindowMetrics \} from 'react-native-safe-area-context';/);
  assert.match(appTsx, /import \{ StatusBar \} from 'expo-status-bar';/);
  assert.match(appTsx, /<StatusBar style="light" \/>/);
  assert.ok((appTsx.match(/edges=\{\['top', 'left', 'right', 'bottom'\]\}/g) ?? []).length >= 2, 'both boot and main screens reserve top/bottom safe-area edges');
  assert.match(appTsx, /safe: \{ flex: 1, backgroundColor: theme\.color\.bg \}/);
});
