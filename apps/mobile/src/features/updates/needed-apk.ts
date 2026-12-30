import { DOWNLOADS_URL } from "@t3tools/shared/distribution";
import * as Schema from "effect/Schema";

/** Plain path segments only, so no `..` or encoding can leave the folder. */
const APK_PATH = /^android\/apk\/(?:[\w+-][\w.+-]*\/)*[\w+-][\w.+-]*\.apk$/;

const ApkRelease = Schema.Struct({
  version: Schema.NonEmptyString,
  versionCode: Schema.Int,
  runtimeVersion: Schema.NonEmptyString,
  url: Schema.String.check(
    Schema.makeFilter(
      (url) =>
        url.startsWith(`${DOWNLOADS_URL}/`) && APK_PATH.test(url.slice(DOWNLOADS_URL.length + 1)),
      { expected: "an APK on F10 Code's download host" },
    ),
  ),
});
export type ApkRelease = typeof ApkRelease.Type;
const decodeApkRelease = Schema.decodeUnknownSync(ApkRelease);

/** The published APK if this install needs it: with the same runtime, over-the-air updates do. */
export function neededApk(
  latest: unknown,
  installed: { readonly versionCode: string | null; readonly runtimeVersion: string | null },
): ApkRelease | null {
  const release = decodeApkRelease(latest);
  return release.versionCode > Number(installed.versionCode ?? Number.NaN) &&
    release.runtimeVersion !== installed.runtimeVersion
    ? release
    : null;
}
