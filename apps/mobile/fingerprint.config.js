// @ts-check
const fs = require("node:fs");
const path = require("node:path");

// Include the major version, which Expo ignores, to prevent OTAs reaching older store binaries.
const appConfig = fs.readFileSync(path.join(__dirname, "app.config.ts"), "utf8");
const version =
  process.env.T3CODE_MOBILE_VERSION ??
  appConfig.match(/^ {2}version: repoEnv\.T3CODE_MOBILE_VERSION \?\? "([^"]+)"/m)?.[1];
const majorVersion = version?.match(/^(\d+)\./)?.[1];
if (!majorVersion) {
  throw new Error("fingerprint.config.js could not read the app version from app.config.ts");
}

// An app takes only updates signed for the certificate it embeds, so a new one needs a new runtime version.
const otaCertificate =
  process.env.F10_MOBILE_OTA_CERTIFICATE_FILE ?? path.join(__dirname, "certs/f10-ota.pem");

module.exports = {
  nativeModuleSourceType: "files",
  // Fetched per ABI by `vp run mobile:rtc-native` and identified by its prebuilt.json pin.
  ignorePaths: ["modules/f10-rtc/prebuilt/**"],
  extraSources: [
    { type: "contents", id: "appMajorVersion", contents: majorVersion },
    ...(fs.existsSync(otaCertificate)
      ? [
          {
            type: "contents",
            id: "otaCertificate",
            contents: fs.readFileSync(otaCertificate, "utf8"),
          },
        ]
      : []),
    // Expo skips symlinks when hashing local modules.
    {
      type: "file",
      filePath: "../../native/apple-speech/AppleSpeechEngine.swift",
      reasons: ["appleSpeech"],
    },
  ],
};
