/**
 * Local Expo config plugin for react-native-webrtc (which does not ship an Expo plugin).
 * Expo's module autolinking already links the native Android/iOS Gradle and podspec targets;
 * here we declare the OS usage descriptions and network state permissions WebRTC expects.
 */
const { withAndroidManifest, withInfoPlist } = require('expo/config-plugins');

module.exports = function withAcmeWebrtc(config) {
  config = withAndroidManifest(config, (mod) => {
    const manifest = mod.modResults.manifest;
    if (!Array.isArray(manifest['uses-permission'])) manifest['uses-permission'] = [];
    for (const name of [
      'android.permission.INTERNET',
      'android.permission.ACCESS_NETWORK_STATE',
      'android.permission.CHANGE_NETWORK_STATE',
    ]) {
      const exists = manifest['uses-permission'].some((p) => p.$ && p.$['android:name'] === name);
      if (!exists) manifest['uses-permission'].push({ $: { 'android:name': name } });
    }
    return mod;
  });
  config = withInfoPlist(config, (mod) => {
    mod.modResults.NSCameraUsageDescription =
      mod.modResults.NSCameraUsageDescription || '允许 Acme AI Studio 使用相机拍摄参考照片。';
    return mod;
  });
  return config;
};
