/**
 * What is there but not seen, or reorders what is: control and format characters (text direction
 * marks among them), line separators, and fillers and variation selectors that draw nothing.
 */
const UNSEEN = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\u2800]/u;

export const hasUnseenCharacter = (text: string) => UNSEEN.test(text);

const PLAIN = /^[\w@%+=,./-]+$/;

/**
 * An absolute path as one word of a command to paste into bash, zsh or fish, or null for one that
 * can't be both safe and readable there. `\` is refused: inside single quotes only fish obeys it.
 */
export const hostPathWord = (path: string): string | null =>
  !path.startsWith("/") || path.includes("\\") || hasUnseenCharacter(path)
    ? null
    : PLAIN.test(path)
      ? path
      : `'${path.replaceAll("'", `'\\''`)}'`;
