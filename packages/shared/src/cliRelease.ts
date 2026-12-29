import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { isReleaseVersion, RELEASE_FEED_URL, WEBSITE_URL } from "./distribution.ts";
import { compareSemverVersions } from "./semver.ts";

export const CLI_RELEASE_CHECKSUMS_FILE = "SHA256SUMS";
/** What f10-gateway installs itself from, beside the archives of its release (Linux only). */
export const GATEWAY_RELEASE_FILES = ["gateway-release.json", "gateway-release.json.sig"] as const;
export const CLI_RELEASE_BASE_URL_ENV = "T3CODE_RELEASE_BASE_URL";

// Keep archive keys aligned with the Linux matrix, Windows ARM64 build, and cli_archive rows in release.yml.
// Node single-executables do not support darwin-x64 and segfault at startup.
const CLI_ARCHIVE_PLATFORM_KEYS = [
  "darwin-arm64",
  "linux-arm64",
  "linux-x64",
  "win32-arm64",
  "win32-x64",
] as const;
export type CliArchivePlatformKey = (typeof CLI_ARCHIVE_PLATFORM_KEYS)[number];

export function cliArchivePlatformKey(
  platform: NodeJS.Platform,
  arch: string,
): CliArchivePlatformKey | undefined {
  const key = `${platform}-${arch}`;
  return CLI_ARCHIVE_PLATFORM_KEYS.find((candidate) => candidate === key);
}

/** Use System32 bsdtar on Windows; Git-for-Windows GNU tar cannot open zip archives. */
export function cliArchiveTarCommand(
  platform: NodeJS.Platform,
  env: Readonly<Record<string, string | undefined>>,
): string {
  if (platform !== "win32") return "tar";
  const systemRoot = env["SystemRoot"] ?? env["windir"] ?? "C:\\Windows";
  return `${systemRoot}\\System32\\tar.exe`;
}

export function cliArchiveFileName(version: string, platformKey: CliArchivePlatformKey): string {
  return `t3-${version}-${platformKey}.${platformKey.startsWith("win32") ? "zip" : "tar.gz"}`;
}

// F10 Code installs and updates take release archives from its own feed.
const CLI_RELEASE_DEFAULT_BASE_URL = RELEASE_FEED_URL;

/** `segments` added to `baseUrl`'s path, keeping its query, such as a signed mirror URL's token. */
export function releaseAssetUrl(baseUrl: string, ...segments: ReadonlyArray<string>): string {
  const url = new URL(baseUrl);
  url.pathname = [url.pathname.replace(/\/+$/, ""), ...segments.map(encodeURIComponent)].join("/");
  return url.toString();
}

/** A file of release `version`, from `baseUrl` laid out as GitHub's release downloads. */
export function cliReleaseAssetUrl(
  version: string,
  fileName: string,
  baseUrl: string | undefined = CLI_RELEASE_DEFAULT_BASE_URL,
): string {
  return releaseAssetUrl(baseUrl?.trim() || CLI_RELEASE_DEFAULT_BASE_URL, `v${version}`, fileName);
}

export function parseChecksums(text: string): ReadonlyMap<string, string> {
  const checksums = new Map<string, string>();
  for (const line of text.split(/\r?\n/)) {
    const match = /^([0-9a-fA-F]{64})\s+\*?(\S.*)$/.exec(line.trim());
    if (match?.[1] !== undefined && match[2] !== undefined) {
      checksums.set(match[2], match[1].toLowerCase());
    }
  }
  return checksums;
}

/** A track as feeds and settings name it: Stable's files are called `latest`. */
export type ReleaseTrack = "latest" | "nightly";

export type CliReleaseChannel = "stable" | "nightly" | "preview";
export const CLI_RELEASE_CHANNELS: ReadonlyArray<CliReleaseChannel> = [
  "stable",
  "nightly",
  "preview",
];

export function cliReleaseChannelOf(version: string): CliReleaseChannel {
  const channel = /^[^-+]+-(nightly|preview)\.\d{8}\.\d+$/.exec(version)?.[1];
  return channel === "nightly" || channel === "preview" ? channel : "stable";
}

/** Whether these versions name different tracks, as releases from before both shared one build do.
 * Preview builds cross nothing. Hosts refuse a crossing outside a track switch, which checks the
 * database first. */
export function crossesReleaseTrack(fromVersion: string, toVersion: string): boolean {
  const from = cliReleaseChannelOf(fromVersion);
  const to = cliReleaseChannelOf(toVersion);
  return from !== to && from !== "preview" && to !== "preview";
}

/**
 * The track an install follows. One build serves both tracks, so its version can't say: the install
 * reports it. Builds from before that report nothing, and theirs does.
 */
export const releaseTrackOf = (version: string, reported: ReleaseTrack | undefined): ReleaseTrack =>
  reported ?? desktopUpdateChannelOf(version);

/** The track a version names. Preview builds have no feed and read as Stable, and so does every
 * build that serves both tracks: use {@link releaseTrackOf} for an install. */
export function desktopUpdateChannelOf(version: string): ReleaseTrack {
  return cliReleaseChannelOf(version) === "nightly" ? "nightly" : "latest";
}

export function desktopDownloadPage(_channel: ReleaseTrack): string {
  return WEBSITE_URL;
}

/**
 * The update feed file a desktop app on this platform reads, which an update mirror publishes at
 * its root beside the release's CLI archives.
 */
export function updateFeedFileName(
  channel: ReleaseTrack,
  platform: NodeJS.Platform,
  arch: string,
): string {
  if (platform === "darwin") return `${channel}-mac.yml`;
  if (platform === "linux")
    return arch === "arm64" ? `${channel}-linux-arm64.yml` : `${channel}-linux.yml`;
  return `${channel}.yml`;
}

/** The feed of the desktop app's Flatpak, which names a release once the Flatpak repository has it. */
export const flatpakUpdateFeedFileName = (channel: ReleaseTrack, arch: string): string =>
  `flatpak-${updateFeedFileName(channel, "linux", arch)}`;

/** Whether a track switch may install `found` after its database check cleared `checked`: any build
 * the switch's track can offer at least as new, since later releases only add migrations. */
export function acceptsTrackSwitchRelease(
  found: string,
  channel: ReleaseTrack,
  checked: string,
): boolean {
  return offeredOnTrack(found, channel) && compareSemverVersions(found, checked) >= 0;
}

/** Whether `channel`'s feed may name `version`: Stable never offers one that says it's a Nightly. */
export const offeredOnTrack = (version: string, channel: ReleaseTrack): boolean => {
  const named = cliReleaseChannelOf(version);
  return channel === "nightly" ? named !== "preview" : named === "stable";
};

/** The release an update feed file names, unchecked. */
export const updateFeedVersion = (feed: string): string | undefined =>
  /^version:\s*["']?([^"'\s]+)/m.exec(feed)?.[1];

/**
 * The feed naming `track`'s newest release, for a client that doesn't know the server's platform:
 * F10 Code's servers are Linux only, and both architectures publish together. The Flatpak's don't,
 * so a server in it needs its `flatpakArch`; its feed is missing until the first one is published.
 */
export const serverUpdateFeedUrl = (track: ReleaseTrack, flatpakArch?: string): string =>
  releaseAssetUrl(
    RELEASE_FEED_URL,
    flatpakArch === undefined
      ? updateFeedFileName(track, "linux", "x64")
      : flatpakUpdateFeedFileName(track, flatpakArch),
  );

/** The release `feed` names when it is newer than `currentVersion`; null when it isn't; undefined when it names none. */
export function newerFeedRelease(currentVersion: string, feed: string): string | null | undefined {
  const version = updateFeedVersion(feed);
  if (version === undefined || !isReleaseVersion(version)) return undefined;
  return compareSemverVersions(version, currentVersion) > 0 ? version : null;
}

const NpmReleaseMigrationManifest = Schema.Struct({
  t3code: Schema.Struct({ databaseMigration: Schema.Int }),
});
const decodeNpmReleaseMigrationManifest = Schema.decodeUnknownOption(NpmReleaseMigrationManifest);

/** Highest database migration a release's server knows, from its npm `t3` manifest. */
export function npmReleaseDatabaseMigration(manifest: unknown): number | undefined {
  return Option.getOrUndefined(decodeNpmReleaseMigrationManifest(manifest))?.t3code
    .databaseMigration;
}
