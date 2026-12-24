const { withAppBuildGradle } = require("expo/config-plugins");

// React Native's template signs release builds with the public debug key. F10_MOBILE_KEYSTORE_FILE
// and F10_MOBILE_KEYSTORE_PASSWORD, read when Gradle runs, sign them with the release key instead.
// Local release builds may keep the debug key, but never one that takes updates and so gets published.
const RELEASE_SIGNING_CONFIG = `
        release {
            def keystoreFile = System.getenv("F10_MOBILE_KEYSTORE_FILE")
            if (keystoreFile) {
                storeFile file(keystoreFile)
                storePassword System.getenv("F10_MOBILE_KEYSTORE_PASSWORD")
                keyAlias 'f10code'
                keyPassword System.getenv("F10_MOBILE_KEYSTORE_PASSWORD")
            } else if (System.getenv("F10_MOBILE_UPDATE_URL")) {
                throw new GradleException("A build that takes updates needs F10_MOBILE_KEYSTORE_FILE.")
            }
        }`;

function replaceOnce(contents, pattern, replacement, description) {
  if (!pattern.test(contents)) {
    throw new Error(
      `withAndroidReleaseSigning: could not find ${description} in app/build.gradle — the Expo template changed; update the plugin.`,
    );
  }
  return contents.replace(pattern, replacement);
}

module.exports = function withAndroidReleaseSigning(config) {
  return withAppBuildGradle(config, (nextConfig) => {
    let { contents } = nextConfig.modResults;
    if (contents.includes("F10_MOBILE_KEYSTORE_FILE")) return nextConfig;
    contents = replaceOnce(
      contents,
      /signingConfigs \{/,
      (match) => match + RELEASE_SIGNING_CONFIG,
      "signingConfigs",
    );
    contents = replaceOnce(
      contents,
      /(buildTypes \{[\s\S]*?\n {8}release \{[\s\S]*?)signingConfig signingConfigs\.debug/,
      (_, before) =>
        `${before}signingConfig System.getenv("F10_MOBILE_KEYSTORE_FILE") ? signingConfigs.release : signingConfigs.debug`,
      "the release build type's signingConfig",
    );
    nextConfig.modResults.contents = contents;
    return nextConfig;
  });
};
