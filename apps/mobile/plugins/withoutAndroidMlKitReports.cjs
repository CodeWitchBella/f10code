const { AndroidConfig, withAndroidManifest } = require("expo/config-plugins");

// ML Kit's speech recognition reports its use to Google through Google DataTransport, which finds
// the uploader by this manifest entry and drops events without it. The app's Play data safety form
// and privacy page rely on this; scripts/f10-mobile.ts checks the built APK.
const DISCOVERY_SERVICE =
  "com.google.android.datatransport.runtime.backends.TransportBackendDiscovery";
const UPLOADER = "backend:com.google.android.datatransport.cct.CctBackendFactory";

module.exports = function withoutAndroidMlKitReports(config) {
  return withAndroidManifest(config, (nextConfig) => {
    const manifest = AndroidConfig.Manifest.ensureToolsAvailable(nextConfig.modResults);
    const application = AndroidConfig.Manifest.getMainApplicationOrThrow(manifest);
    application.service = [
      ...(application.service ?? []).filter(
        (service) => service.$["android:name"] !== DISCOVERY_SERVICE,
      ),
      {
        $: { "android:name": DISCOVERY_SERVICE },
        "meta-data": [{ $: { "android:name": UPLOADER, "tools:node": "remove" } }],
      },
    ];
    return nextConfig;
  });
};
