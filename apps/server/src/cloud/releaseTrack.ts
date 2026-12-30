import type { ReleaseTrack } from "@t3tools/shared/cliRelease";
import { desktopUpdateChannelOf } from "@t3tools/shared/cliRelease";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import { DOWNLOADS_URL } from "@t3tools/shared/distribution";
import { flatpakInfoName } from "@t3tools/shared/flatpakOverride";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import packageJson from "../../package.json" with { type: "json" };
import { runningFromDeb } from "../gateway/gatewayEntry.ts";

const APT_SOURCES_DIR = "/etc/apt/sources.list.d";

/** Also written by scripts/f10-install.sh: `nightly` or `latest`. */
const releaseTrackPath = (path: Path.Path, baseDir: string) =>
  path.join(baseDir, "runtime", "track");

/** Whether an apt source, in either of apt's formats, follows F10 Code's nightly suite. */
export const followsNightlySuite = (source: string): boolean =>
  source.split(/\n\s*\n/).some((stanza) => {
    const lines = stanza.split("\n").filter((line) => !line.trimStart().startsWith("#"));
    const text = lines.join("\n");
    if (!text.includes(`${DOWNLOADS_URL}/apt`) || /^Enabled:\s*no\s*$/im.test(text)) return false;
    return (
      /^Suites:.*\bnightly\b/im.test(text) ||
      lines.some((line) => /^\s*deb\s.*\/apt\/?\s+nightly\s/.test(line))
    );
  });

const aptReleaseTrack = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const names = yield* fs
    .readDirectory(APT_SOURCES_DIR)
    .pipe(Effect.orElseSucceed((): Array<string> => []));
  for (const name of names) {
    if (!/\.(?:sources|list)$/.test(name)) continue;
    const source = yield* fs
      .readFileString(path.join(APT_SOURCES_DIR, name))
      .pipe(Effect.orElseSucceed(() => ""));
    if (followsNightlySuite(source)) return "nightly" as const;
  }
  return "latest" as const;
});

/**
 * The track this install follows. Stable and Nightly are the same build, so what installed it says:
 * the Flatpak's branch, apt's source, or the file `f10 update --channel` and the installer write.
 */
export const installedReleaseTrack = Effect.fn("releaseTrack.installed")(function* (
  baseDir: string,
): Effect.fn.Return<ReleaseTrack, never, FileSystem.FileSystem | Path.Path> {
  const branch = flatpakInfoName(yield* HostProcess.FlatpakInfo, "Instance", "branch");
  if (branch !== undefined) return branch === "nightly" ? "nightly" : "latest";
  if (yield* runningFromDeb) return yield* aptReleaseTrack;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const saved = yield* fs
    .readFileString(releaseTrackPath(path, baseDir))
    .pipe(Effect.orElseSucceed(() => ""));
  switch (saved.trim()) {
    case "nightly":
      return "nightly";
    case "latest":
      return "latest";
    default:
      return desktopUpdateChannelOf(packageJson.version);
  }
});

export const saveReleaseTrack = Effect.fn("releaseTrack.save")(function* (
  baseDir: string,
  track: ReleaseTrack,
) {
  const path = yield* Path.Path;
  yield* writeFileStringAtomically({
    filePath: releaseTrackPath(path, baseDir),
    contents: `${track}\n`,
  });
});
