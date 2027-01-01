import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { injectAndroidReleaseSigning } from '../scripts/configure-android-release-signing.mjs';

const env = {
  ACME_KEYSTORE_FILE: '/runner/temp/acme-release.keystore',
  ACME_KEYSTORE_PASSWORD: 'dummy-password-for-template-test',
  ACME_KEY_ALIAS: 'acmeaistudio',
  ACME_KEY_PASSWORD: 'dummy-password-for-template-test',
};

const sampleGradle = `apply plugin: "com.android.application"

android {
    namespace 'com.mryunqi.acmeaistudio'
    defaultConfig {
        applicationId 'com.mryunqi.acmeaistudio'
        versionCode 1
        versionName "0.2.0"
    }
    signingConfigs {
        debug {
            storeFile file('debug.keystore')
            storePassword 'android'
            keyAlias 'androiddebugkey'
            keyPassword 'android'
        }
    }
    buildTypes {
        debug {
            signingConfig signingConfigs.debug
        }
        release {
            // comment
            signingConfig signingConfigs.debug
            shrinkResources false
        }
    }
}
`;

test('Android release signing: wires signingConfigs.release to env vars and keeps package com.mryunqi.acmeaistudio', () => {
  const out = injectAndroidReleaseSigning(sampleGradle, env);
  assert.match(out, /namespace 'com\.mryunqi\.acmeaistudio'/);
  assert.match(out, /applicationId 'com\.mryunqi\.acmeaistudio'/);
  assert.match(out, /signingConfigs\.release/);
  assert.match(out, /storeFile file\(System\.getenv\('ACME_KEYSTORE_FILE'\)\)/);
  assert.match(out, /storePassword System\.getenv\('ACME_KEYSTORE_PASSWORD'\)/);
  assert.match(out, /keyAlias System\.getenv\('ACME_KEY_ALIAS'\)/);
  assert.match(out, /keyPassword System\.getenv\('ACME_KEY_PASSWORD'\)/);
  assert.doesNotMatch(out, /dummy-password-for-template-test/, 'passwords must never be interpolated into build.gradle');
  assert.match(out, /debug \{\s*signingConfig signingConfigs\.debug/s, 'debug build keeps debug signing');
});

test('Android release signing: fails closed on missing env or unexpected package', () => {
  assert.throws(() => injectAndroidReleaseSigning(sampleGradle, {}), /Missing signing environment variables/);
  const wrongPkg = sampleGradle.replace(/com\.mryunqi\.acmeaistudio/g, 'com.example.other');
  assert.throws(() => injectAndroidReleaseSigning(wrongPkg, env), /refusing to build/);
});

test('Mobile app.json pins package com.mryunqi.acmeaistudio and numeric version compatible with native builds', () => {
  const appJson = JSON.parse(readFileSync(new URL('../mobile/app.json', import.meta.url), 'utf8'));
  assert.equal(appJson.expo.android.package, 'com.mryunqi.acmeaistudio');
  assert.equal(appJson.expo.ios.bundleIdentifier, 'com.mryunqi.acmeaistudio');
  assert.equal(appJson.expo.version, '0.2.5');
  assert.equal(appJson.expo.android.versionCode, 16);
  assert.equal(appJson.expo.ios.buildNumber, '16');
});
