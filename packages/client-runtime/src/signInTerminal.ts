import { msg, type Msg } from "gt-i18n";

/**
 * A sign-in that a provider's own program runs in a terminal, for clients that show its text and
 * keys as their own rows, and for the link and code that every client offers to open and copy.
 */

const CONTROL =
  /\x1b\[([0-?]*)[ -/]*([@-~])|\x1b[\]P^_X][^\x07\x1b]*(?:\x07|\x1b\\|$)|\x1b[ -/]*[0-~]|\x1b$|[\x00-\x1f\x7f]/gu;

/** The text on the terminal's screen, where a prompt or a spinner draws over what was there. */
function screenText(output: string): string {
  const lines: string[][] = [[]];
  let row = 0;
  let column = 0;
  const write = (text: string) => {
    const line = (lines[row] ??= []);
    for (const character of text) {
      while (line.length < column) line.push(" ");
      line[column++] = character;
    }
  };
  const move = (command: string, parameters: string) => {
    const [first = 0, second = 0] = parameters.split(";").map((value) => Number(value) || 0);
    const count = Math.min(first || 1, 1_000);
    if (command === "A" || command === "F") row = Math.max(0, row - count);
    if (command === "B" || command === "E") row += count;
    if (command === "E" || command === "F") column = 0;
    if (command === "C") column += count;
    if (command === "D") column = Math.max(0, column - count);
    if (command === "G") column = count - 1;
    if (command === "H" || command === "f") {
      row = count - 1;
      column = Math.min(second || 1, 1_000) - 1;
    }
    while (lines.length <= row) lines.push([]);
    const line = lines[row]!;
    if (command === "K") {
      if (first === 0) line.length = Math.min(line.length, column);
      else if (first === 1) line.fill(" ", 0, column + 1);
      else line.length = 0;
    }
    if (command === "J") {
      if (first === 0) {
        line.length = Math.min(line.length, column);
        lines.length = row + 1;
      } else if (first >= 2) lines.splice(0, lines.length, ...lines.map(() => []));
    }
  };
  let end = 0;
  for (const match of output.matchAll(CONTROL)) {
    write(output.slice(end, match.index));
    end = match.index + match[0].length;
    if (match[2] !== undefined) move(match[2], match[1] ?? "");
    else if (match[0] === "\r") column = 0;
    else if (match[0] === "\b") column = Math.max(0, column - 1);
    else if (match[0] === "\n") {
      row += 1;
      // A terminal's own line end comes with a return, unless the program draws by itself.
      lines[row] ??= [];
    }
  }
  write(output.slice(end));
  return lines
    .map((line) => line.join("").trimEnd())
    .join("\n")
    .replace(/\n{3,}/gu, "\n\n")
    .trim();
}

export interface SignInTerminalText {
  readonly text: string;
  /** The page the program asks to open, where it names one. */
  readonly url: string | null;
  /** The code to enter there. */
  readonly code: string | null;
}

export function readSignInTerminal(output: string): SignInTerminalText {
  const text = screenText(output);
  // The last ones, as another try shows another code.
  return {
    text,
    url: text.match(/https:\/\/[^\s"'<>]+[^\s"'<>.,;:)]/gu)?.at(-1) ?? null,
    code: text.match(/\b[A-Z0-9]{4}-[A-Z0-9]{4,5}\b/gu)?.at(-1) ?? null,
  };
}

/** The keys a program in a terminal asks for that a phone's keyboard doesn't have. */
export const SIGN_IN_TERMINAL_KEYS: ReadonlyArray<{
  readonly id: string;
  /** Drawn on the key, in every language. */
  readonly glyph: string;
  readonly name: string | Msg;
  readonly data: string;
}> = [
  { id: "up", glyph: "↑", name: msg("Arrow up"), data: "\u001b[A" },
  { id: "down", glyph: "↓", name: msg("Arrow down"), data: "\u001b[B" },
  { id: "enter", glyph: "⏎", name: msg("Enter key"), data: "\r" },
  { id: "interrupt", glyph: "Ctrl-C", name: msg("Control C"), data: "\u0003" },
];

/** Sends quick presses one after another, in their order. After one that fails the others are dropped. */
export function makeSignInKeyQueue(): (send: () => Promise<boolean>) => void {
  let last = Promise.resolve(true);
  let waiting = 0;
  return (send) => {
    const before = waiting === 0 ? Promise.resolve(true) : last;
    waiting += 1;
    last = before
      .then((sent) => sent && send())
      .catch(() => false)
      .finally(() => {
        waiting -= 1;
      });
  };
}
