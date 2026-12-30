#!/usr/bin/env node
/**
 * Injects the release signingConfig into Expo prebuild's generated
 * mobile/android/app/build.gradle. Never writes credentials into source files:
 * the keystore file path and passwords are passed via environment variables by CI.
 *
 * Required env:
 *   ACME_KEYSTORE_FILE      absolute path to the decoded release keystore on the runner
 *   ACME_KEYSTORE_PASSWORD  keystore password (PKCS12 store password)
 *   ACME_KEY_ALIAS          key alias inside the keystore
 *   ACME_KEY_PASSWORD       key password (same as store password for PKCS12)
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export function assertKeystoreEnv(env) {
  const names = ['ACME_KEYSTORE_FILE', 'ACME_KEYSTORE_PASSWORD', 'ACME_KEY_ALIAS', 'ACME_KEY_PASSWORD'];
  const missing = names.filter((key) => typeof env[key] !== 'string' || env[key].trim() === '');
  if (missing.length > 0) throw new Error('Missing signing environment variables: ' + missing.join(', '));
}

export function injectAndroidReleaseSigning(buildGradleText, env = process.env) {
  assertKeystoreEnv(env);
  const required = {
    applicationId: /applicationId\s+['"]com\.mryunqi\.acmeaistudio['"]/,
    debugSigning: /signingConfigs\s*\{[\s\S]*?debug\s*\{[\s\S]*?keyPassword\s+['"]android['"][\s\S]*?\}[\s\S]*?\}/,
    releaseDebug: /release\s*\{[\s\S]*?signingConfig\s+signingConfigs\.debug/,
  };
  for (const [name, pattern] of Object.entries(required)) {
    if (!pattern.test(buildGradleText)) {
      throw new Error('Unexpected Expo build.gradle structure (failed check: ' + name + '); refusing to build an unsigned or wrongly-packaged release');
    }
  }

  const releaseSigningConfig = [
    '        release {',
    "            storeFile file(System.getenv('ACME_KEYSTORE_FILE'))",
    "            storePassword System.getenv('ACME_KEYSTORE_PASSWORD')",
    "            keyAlias System.getenv('ACME_KEY_ALIAS')",
    "            keyPassword System.getenv('ACME_KEY_PASSWORD')",
    '        }',
  ].join('\n');

  // Replace buildTypes.release first (it is the only release block in a fresh Expo template),
  // then append signingConfigs.release so a regex can never confuse the two blocks.
  const withReleaseType = buildGradleText.replace(
    /(\n\s*release\s*\{\s*\n(?:\s*\/\/[^\n]*\n)*\s*)signingConfig\s+signingConfigs\.debug/,
    '$1signingConfig signingConfigs.release',
  );
  if (withReleaseType === buildGradleText) {
    throw new Error('Failed to point buildTypes.release at signingConfigs.release');
  }

  const withSigningConfig = withReleaseType.replace(
    /(signingConfigs\s*\{\r?\n\s*debug\s*\{[\s\S]*?\r?\n\s*\})(\r?\n\s*\})/,
    (_match, debugBlock, closing) => debugBlock + '\n' + releaseSigningConfig + closing,
  );
  if (withSigningConfig === withReleaseType) {
    throw new Error('Failed to insert signingConfigs.release into build.gradle');
  }
  return withSigningConfig;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const target = resolve(process.argv[2] ?? 'mobile/android/app/build.gradle');
  const updated = injectAndroidReleaseSigning(readFileSync(target, 'utf8'));
  writeFileSync(target, updated, 'utf8');
  console.log('Configured release signing for com.mryunqi.acmeaistudio at ' + target);
}
