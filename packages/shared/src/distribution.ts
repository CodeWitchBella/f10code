/**
 * This fork's own identity. F10 Code ships from f10code.app, apart from upstream T3 Code, whose
 * trademark policy (TRADEMARK.md) requires forks to carry their own name and icons. Internal names
 * (packages, `T3CODE_*` variables, the `t3` executable inside a runtime) stay upstream's to keep
 * rebases small.
 */
export const PRODUCT_NAME = "F10 Code";
export const UPSTREAM_PRODUCT_NAME = "T3 Code";
/** German compounds hyphenate the name ("T3-Code-Server"). */
const UPSTREAM_PRODUCT_COMPOUND = "T3-Code";
const PRODUCT_COMPOUND = "F10-Code";
export const WEBSITE_URL = "https://f10code.app";
/** The privacy policy and the terms, on one page. */
export const LEGAL_URL = `${WEBSITE_URL}/legal`;
/**
 * Every file CI publishes. A host of its own, so nothing in the release bucket can run on the
 * website's origin.
 */
export const DOWNLOADS_URL = "https://dl.f10code.app";
/** The mobile app's over-the-air updates. Installed apps have it baked in, so it can never move. */
export const OTA_URL = "https://ota.f10code.app";
/** Upstream's hosted web app; thread and prompt links still accept it. */
export const DEFAULT_HOSTED_APP_URL = "https://app.t3.codes";
/**
 * Every release's files live in `v<version>/` here, beside each track's feeds (`latest-linux.yml`,
 * `nightly-linux-arm64.yml`), which name its newest release for servers, and with `flatpak-` in
 * front for the desktop app. Installed copies read this URL, so the layout can never move.
 * `T3CODE_RELEASE_BASE_URL` overrides it for the server.
 */
export const RELEASE_FEED_URL = `${DOWNLOADS_URL}/releases`;
/** Lists that change between releases, republished daily by apps/server/scripts/f10-feeds.ts. */
export const MODEL_MANIFEST_URL = `${DOWNLOADS_URL}/feeds/model-manifest.json`;
export const MODEL_PRICES_URL = `${DOWNLOADS_URL}/feeds/model-prices.json`;
/** The folder of Electron `version`'s spellcheck dictionaries, under lowercase names as Chromium asks for them. */
export const spellcheckDictionariesUrl = (version: string): string =>
  `${DOWNLOADS_URL}/spellcheck/v${version}/`;
export const INSTALL_SCRIPT_URL = `${DOWNLOADS_URL}/install.sh`;

/**
 * What F10's own releases are called; nothing else may enter a command the user pastes. The nightly
 * form is from before one build served both tracks.
 */
const RELEASE_VERSION = /^\d{1,9}\.\d{1,9}\.\d{1,9}-(?:f10|nightly\.\d{8})\.\d{1,9}$/;

/**
 * The web app the F10 team hosts for a track, where new installs' pairing links open. It only
 * signals through the default ntfy server.
 */
export const hostedWebAppUrl = (track: "latest" | "nightly"): string =>
  track === "nightly" ? "https://nightly.f10code.app" : "https://app.f10code.app";

export const isHostedWebAppUrl = (url: string): boolean =>
  /^https:\/\/(?:app|nightly)\.f10code\.app(?:\/|$)/.test(url);

export const isReleaseVersion = (version: string): boolean => RELEASE_VERSION.test(version);

/** Older for certain: a nightly and a Stable compare by their `X.Y.Z` only. */
export const isOlderRelease = (version: string, than: string): boolean => {
  if (!isReleaseVersion(version) || !isReleaseVersion(than)) return false;
  const numbers = (text: string) => text.replace("-f10.", ".").replace("-nightly.", ".").split(".");
  const [a, b] = [numbers(version), numbers(than)];
  const compared = a.length === b.length ? a.length : 3;
  for (let i = 0; i < compared; i++) {
    const difference = Number(a[i]) - Number(b[i]);
    if (difference !== 0) return difference < 0;
  }
  return false;
};

/** The same or newer for certain, so installing it can't bring back an older gateway. */
export const isReleaseAtLeast = (version: string, than: string): boolean =>
  isReleaseVersion(version) && (version === than || isOlderRelease(than, version));

/**
 * Installs `version`, or the track's newest release if `version` isn't F10's or is older than the
 * gateway's. That can be older too (Nightly to Stable): check {@link isReleaseAtLeast} first.
 * `settings`: the installer's other variables, quoted for the shell.
 */
export const installerCommand = (
  version?: string,
  gatewayVersion = "",
  settings: ReadonlyArray<string> = [],
): string =>
  `curl -fsSL ${INSTALL_SCRIPT_URL} | ${
    version !== undefined && isReleaseVersion(version) && !isOlderRelease(version, gatewayVersion)
      ? `T3CODE_VERSION=${version} `
      : ""
  }${settings.map((setting) => `${setting} `).join("")}sh`;

/**
 * A third-party file downloaded at runtime, pinned to the sha256 of `upstream`'s bytes.
 * scripts/f10-mirror.ts copies them.
 */
export type MirroredFile = {
  readonly sha256: string;
  readonly upstream: string;
  /** Its license and notice files, served beside it when the file doesn't carry them itself. */
  readonly licenses?: ReadonlyArray<string>;
};

/** Where `file`'s bytes come from. */
export const mirroredSource = (file: MirroredFile): string => file.upstream;

/**
 * Where F10 Code downloads `file`: dl.f10code.app serves its bytes unchanged, immutably, at
 * `deps/<sha256>/<upstream file name>`.
 */
export const mirroredUrl = (file: MirroredFile): string =>
  `${DOWNLOADS_URL}/deps/${file.sha256}/${file.upstream.slice(file.upstream.lastIndexOf("/") + 1)}`;
/** Links to threads through a hosted app. Off: they name an environment's address, which F10's can't connect to. */
export const HOSTED_APP_LINKS: boolean = false;

/** The command on PATH. Upstream's is `t3`, so both can be installed on one machine. */
export const CLI_COMMAND = "f10";
const UPSTREAM_CLI_COMMAND = "t3";
/** The background service's systemd unit, launchd label and scheduled task stem. */
export const BOOT_SERVICE_NAME = "f10code";
/** The fork's public repository, which builds the releases and tags each one. */
export const SOURCE_REPOSITORY = "CodeWitchBella/f10code";
export const RELEASE_TAG_PREFIX = "f10/v";

/** Under the user's home directory; holds the database, worktrees and VM images. */
export const HOME_DIRECTORY_NAME = ".f10";
/** The sandboxed Flatpak's home, under the app's `$XDG_DATA_HOME`; the host VM broker's install records it. */
export const SANDBOX_HOME_DIRECTORY_NAME = HOME_DIRECTORY_NAME.replace(/^\./u, "");
/** Upstream T3 Code's home, which the desktop app offers to copy or move on its first start. */
export const UPSTREAM_HOME_DIRECTORY_NAME = ".t3";

export const DESKTOP_APP_ID = "app.f10code.desktop";
export const DESKTOP_EXECUTABLE_NAME = "f10code";
/** Linux desktop entry id, which Electron also uses as the window class. */
export const LINUX_DESKTOP_ENTRY_ID = "app.f10code.F10Code";
/** Electron's user data folder name (cookies, local storage, GPU caches). */
export const DESKTOP_USER_DATA_NAME = "f10code";
export const DESKTOP_URL_SCHEME = "f10code";
export const UPSTREAM_DESKTOP_URL_SCHEME = "t3code";
/** Both apps' link schemes on any channel (`f10code:`, `t3code-dev:`), for links either may open. */
export const APP_LINK_PROTOCOL = /^(?:f10code|t3code)(?:-[a-z]+)?:$/;

/** Upstream's command where it opens a quoted string or code span: `t3 up`, "t3 pair", `t3`. */
const UPSTREAM_CLI_REFERENCE = new RegExp(`(?<=[\`"'])${UPSTREAM_CLI_COMMAND}(?= |\\\\?\`)`, "g");

/**
 * Upstream's year in review. Its ranking describes T3 Code's users and its card carries T3's logo;
 * see vm-fork/hidden.md.
 */
export const OFFERS_WRAPPED: boolean = false;

/** Replaces upstream's product name and command in user-facing text. */
export const withProductName = (text: string): string =>
  text
    .replaceAll(UPSTREAM_PRODUCT_NAME, PRODUCT_NAME)
    .replaceAll(UPSTREAM_PRODUCT_COMPOUND, PRODUCT_COMPOUND)
    .replace(UPSTREAM_CLI_REFERENCE, CLI_COMMAND);

/** Whether {@link withProductName} would change `text`. */
export const mentionsUpstream = (text: string): boolean =>
  text.includes(UPSTREAM_PRODUCT_NAME) ||
  text.includes(UPSTREAM_PRODUCT_COMPOUND) ||
  new RegExp(UPSTREAM_CLI_REFERENCE.source).test(text);
