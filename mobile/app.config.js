// Expo dynamic config: injects the CI release tag into expo-constants at prebuild time.
// Falls back to app.json values when ACME_RELEASE_TAG is not set (local/dev).
module.exports = ({ config }) => ({
  ...config,
  extra: {
    ...(config.extra || {}),
    acmeReleaseTag: process.env.ACME_RELEASE_TAG || null,
  },
});
