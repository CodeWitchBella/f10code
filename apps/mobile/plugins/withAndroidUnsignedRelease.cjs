const { withAppBuildGradle } = require("expo/config-plugins");

// React Native's template signs release builds with the public debug key. A build that takes updates
// is one to publish, so it stays unsigned until scripts/f10-mobile-release.sh signs it.
const TEMPLATE =
  /(buildTypes \{[\s\S]*?\n {8}release \{[\s\S]*?)signingConfig signingConfigs\.debug/;

module.exports = function withAndroidUnsignedRelease(config) {
  return withAppBuildGradle(config, (nextConfig) => {
    const { contents } = nextConfig.modResults;
    if (contents.includes("F10_MOBILE_UPDATE_URL")) return nextConfig;
    if (!TEMPLATE.test(contents)) {
      throw new Error(
        "withAndroidUnsignedRelease: could not find the release build type's signingConfig in app/build.gradle — the Expo template changed; update the plugin.",
      );
    }
    nextConfig.modResults.contents = contents.replace(
      TEMPLATE,
      '$1signingConfig System.getenv("F10_MOBILE_UPDATE_URL") ? null : signingConfigs.debug',
    );
    return nextConfig;
  });
};
