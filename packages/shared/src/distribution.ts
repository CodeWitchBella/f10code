/**
 * This fork's own identity. F10 Code ships from f10code.app, apart from upstream T3 Code, whose
 * trademark policy (TRADEMARK.md) requires forks to carry their own name and icons. Internal names
 * (packages, `T3CODE_*` variables, the `t3` CLI) stay upstream's to keep rebases small.
 */
export const PRODUCT_NAME = "F10 Code";
export const UPSTREAM_PRODUCT_NAME = "T3 Code";
export const WEBSITE_URL = "https://f10code.app";
/** The fork's public repository, where `scripts/f10-release.sh` pushes each release's tag. */
export const SOURCE_REPOSITORY = "CodeWitchBella/t3code";
export const RELEASE_TAG_PREFIX = "f10/v";

/** Under the user's home directory; holds the database, worktrees and VM images. */
export const HOME_DIRECTORY_NAME = ".f10";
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

/** Replaces upstream's product name in user-facing text. */
export const withProductName = (text: string): string =>
  text.replaceAll(UPSTREAM_PRODUCT_NAME, PRODUCT_NAME);
