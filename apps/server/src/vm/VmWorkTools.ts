// oxlint-disable effecttsgo/node-builtin-import -- the MCP SDK's transport takes Node requests.
/**
 * An MCP server whose tools work in one thread's VM, for an agent that runs somewhere else. All a
 * tool touches is in the guest, as the guest's user: paths go to it as they came and only it
 * resolves them. The caller and the guest are both untrusted, so every answer has a limit.
 */
import * as NodeCrypto from "node:crypto";
import type * as NodeHttp from "node:http";

import type { VmUserMcpHandler } from "@t3tools/vm-firecracker/proxy";
import {
  VM_GUEST_HOME,
  type VmError,
  type VmHandle,
  VmRuntime,
  vmGuestProxyEnv,
} from "@t3tools/vm-firecracker/runtime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FiberSet from "effect/FiberSet";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import { decodeGuestText, runGuestCommand } from "./guestCommand.ts";
import type { VmBackgroundCommands } from "./VmBackgroundCommands.ts";
import { type VmThreadPlace, VmThreadWorkspace } from "./VmThreadWorkspace.ts";

/**
 * What one answer holds of a command's output, a file or a search. OpenCode cuts what is above 50 KiB
 * or 2,000 lines, and names a file with the rest that no tool here can read.
 */
const ANSWER_BYTES = 48 * 1024;
const ANSWER_LINES = 1_800;
const LINE_CHARS = 2_000;
const SEARCH_LINE_CHARS = 400;
const READ_LINES = 1_000;
const SEARCH_RESULTS = 200;
const EDIT_MAX_BYTES = 4 * 1024 * 1024;
const IMAGE_MAX_BYTES = 5 * 1024 * 1024;
const FILE_TIMEOUT = Duration.seconds(60);
const SHELL_TIMEOUT_MS = 120_000;
const SHELL_MAX_TIMEOUT_MS = 600_000;
const MAX_CALLS = 16;
const MAX_SESSIONS = 16;
/** In the guest's home. Each command in the background keeps its output and state in a folder here. */
const BACKGROUND_DIR = ".t3/work";

const FilePath = Schema.String.annotate({
  description: "Path of the file, absolute or relative to the project folder",
});
const SearchPath = Schema.optionalKey(
  Schema.String.annotate({
    description: "File or folder to search, the project folder if left out",
  }),
);
/** Its braces are expanded here, in the server. */
const FilePattern = Schema.String.check(Schema.isMaxLength(1_000));
const BackgroundId = Schema.String.annotate({ description: "The id that shell gave" });

const TOOLS = {
  shell: {
    description:
      "Run a command with bash in the project folder. Use it for builds, tests, git and other programs; use the other tools to read, search and change files. What it leaves running ends with the call: set background for a server or anything else that has to go on. You are told when a background command ends, also after your turn, so don't wait for one with sleep.",
    input: Schema.Struct({
      command: Schema.String,
      workdir: Schema.optionalKey(
        Schema.String.annotate({
          description: "Folder to run in, the project folder if left out",
        }),
      ),
      timeout: Schema.optionalKey(
        Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: SHELL_MAX_TIMEOUT_MS })).annotate({
          description: `Milliseconds, ${SHELL_TIMEOUT_MS} if left out. Not for background commands`,
        }),
      ),
      background: Schema.optionalKey(
        Schema.Boolean.annotate({
          description: "Return at once with an id for shell_output and shell_stop",
        }),
      ),
    }),
  },
  shell_output: {
    description: "Read the latest output of a background command, and whether it still runs.",
    input: Schema.Struct({ id: BackgroundId }),
  },
  shell_stop: {
    description: "Stop a background command.",
    input: Schema.Struct({ id: BackgroundId }),
  },
  read: {
    description:
      'Read a text file or an image. Each line of text comes with its number, as "12: text".',
    input: Schema.Struct({
      path: FilePath,
      offset: Schema.optionalKey(
        Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 1e9 })).annotate({
          description: "First line, from 1",
        }),
      ),
      limit: Schema.optionalKey(
        Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: READ_LINES })).annotate({
          description: `Lines to read, ${READ_LINES} if left out`,
        }),
      ),
    }),
  },
  write: {
    description:
      "Write a whole file, replacing it if it exists. Prefer edit to change part of a file.",
    input: Schema.Struct({ path: FilePath, content: Schema.String }),
  },
  edit: {
    description:
      "Replace an exact piece of text in a file. oldString must match exactly, without line numbers, and be in the file once unless replaceAll is true.",
    input: Schema.Struct({
      path: FilePath,
      oldString: Schema.String,
      newString: Schema.String,
      replaceAll: Schema.optionalKey(Schema.Boolean),
    }),
  },
  grep: {
    description:
      "Search the contents of files with an extended regular expression. Files that Git ignores are left out unless path is one of them.",
    input: Schema.Struct({
      pattern: Schema.String,
      path: SearchPath,
      include: Schema.optionalKey(
        FilePattern.annotate({ description: "Only files like this, such as *.ts" }),
      ),
    }),
  },
  glob: {
    description:
      "Find files by name, such as **/*.ts. Files that Git ignores are left out unless path is one of them.",
    input: Schema.Struct({ pattern: FilePattern, path: SearchPath }),
  },
} as const;
type ToolName = keyof typeof TOOLS;
type ToolInput<Name extends ToolName> = (typeof TOOLS)[Name]["input"]["Type"];
const DECODERS = {
  shell: Schema.decodeUnknownEffect(TOOLS.shell.input),
  shell_output: Schema.decodeUnknownEffect(TOOLS.shell_output.input),
  shell_stop: Schema.decodeUnknownEffect(TOOLS.shell_stop.input),
  read: Schema.decodeUnknownEffect(TOOLS.read.input),
  write: Schema.decodeUnknownEffect(TOOLS.write.input),
  edit: Schema.decodeUnknownEffect(TOOLS.edit.input),
  grep: Schema.decodeUnknownEffect(TOOLS.grep.input),
  glob: Schema.decodeUnknownEffect(TOOLS.glob.input),
} satisfies {
  [Name in ToolName]: (input: unknown) => Effect.Effect<ToolInput<Name>, Schema.SchemaError>;
};

const TOOL_LIST = Object.entries(TOOLS).map(([name, { description, input }]) => ({
  name,
  description,
  inputSchema: Schema.toJsonSchemaDocument(input).schema as { type: "object" },
}));

type Content =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "image"; readonly data: string; readonly mimeType: string };

/** Told to the model as the tool's answer. */
class WorkToolError extends Schema.TaggedError<WorkToolError>()("WorkToolError", {
  message: Schema.String,
}) {}
const refuse = (message: string) => new WorkToolError({ message });

const text = (value: string): ReadonlyArray<Content> => [{ type: "text", text: value }];
const cutLine = (line: string, chars: number) =>
  line.length > chars ? `${line.slice(0, chars)}... (line cut)` : line;

// Output goes through a `cat` that ends soon after the command, or whatever that left behind would
// hold the call open.
const SHELL_SCRIPT = `cd -- "$1" || exit 1
exec 4> >(exec cat)
reader=$!
/bin/bash -c "$2" </dev/null >&4 2>&1 4>&-
code=$?
exec 4>&-
{ sleep 0.3; kill "$reader"; } >/dev/null 2>&1 &
wait "$reader" 2>/dev/null
exit "$code"
`;

const BACKGROUND_PREPARE_SCRIPT = `cd -- "$1" || exit 1
mkdir -p "$HOME/$2" || exit 2
`;
// The boot id tells a later guest's process with the same number apart. What it leaves running ends with it.
const BACKGROUND_SCRIPT = `cd -- "$1" || exit 1
set -- "$HOME/$2" "$3"
echo "$$ $(cat /proc/sys/kernel/random/boot_id)" >"$1/new" && mv "$1/new" "$1/process" || exit 2
echo started
exec </dev/null >"$1/output" 2>&1
/bin/bash -c "$2"
code=$?
echo "$code" >"$1/exit"
exit "$code"
`;
const BACKGROUND_STATE = `cd || exit 2
[ -e "$1/process" ] || exit 3
read -r pid boot <"$1/process"
runs() {
  [ ! -e "$1/exit" ] && [ "$boot" = "$(cat /proc/sys/kernel/random/boot_id)" ] && kill -0 -- "-$pid" 2>/dev/null
}
`;
const BACKGROUND_OUTPUT_SCRIPT = `${BACKGROUND_STATE}if runs "$1"; then echo running
elif [ -e "$1/exit" ]; then echo "exit $(head -c 8 "$1/exit")"
else echo ended; fi
exec tail -c "$2" -- "$1/output"
`;
const BACKGROUND_STOP_SCRIPT = `${BACKGROUND_STATE}runs "$1" || exit 4
kill -TERM -- "-$pid"
for i in 1 2 3 4 5 6 7 8 9 10; do
  kill -0 -- "-$pid" 2>/dev/null || exit 0
  sleep 0.2
done
kill -KILL -- "-$pid"
exit 0
`;

const STOPPED_BY_USER = "The user stopped the thread, so the command was not started.";

const NOT_FOUND = 3;
const IS_FOLDER = 4;
const NOT_A_FILE = 5;
const NO_ACCESS = 6;
const REGULAR_FILE = `[ ! -d "$1" ] || exit ${IS_FOLDER}
[ -f "$1" ] || exit ${NOT_A_FILE}
`;
const READ_LINES_SCRIPT = `[ -e "$1" ] || exit ${NOT_FOUND}
${REGULAR_FILE}[ -r "$1" ] || exit ${NO_ACCESS}
tail -n "+$2" -- "$1" | head -n "$3"
`;
const READ_BYTES_SCRIPT = `[ -e "$1" ] || exit ${NOT_FOUND}
${REGULAR_FILE}[ -r "$1" ] || exit ${NO_ACCESS}
exec head -c "$2" -- "$1"
`;
// Written only once all of it arrived. Into the file that is there, so a link or a mode stays.
const WRITE_SCRIPT = `new=$(mktemp) || exit 2
trap 'rm -f "$new"' EXIT
cat >"$new" && [ "$(stat -c %s "$new")" = "$2" ] || exit 2
if [ -e "$1" ]; then
  ${REGULAR_FILE}  done=Replaced
else
  mkdir -p -- "\${1%/*}" || exit ${NO_ACCESS}
  done=Created
fi
cat "$new" >"$1" || exit ${NO_ACCESS}
echo "$done"
`;

// What Git tracks or would add, from Git; a folder that it ignores or that isn't in a repository is
// searched as it is.
const SEARCH_START = `[ -e "$1" ] || exit ${NOT_FOUND}
if [ -d "$1" ]; then cd -- "$1" || exit ${NO_ACCESS}; fi
in_git() {
  [ "$(git rev-parse --is-inside-work-tree 2>/dev/null)" = true ] && ! git check-ignore -q -- "$PWD"
}
`;
const GREP_SCRIPT = `${SEARCH_START}pattern=$2
if [ ! -d "$1" ]; then exec grep -nHIE -e "$pattern" -- "$1"; fi
shift 2
if in_git; then exec git -c core.quotePath=false grep --no-color --untracked -nIE -e "$pattern" -- "$@"; fi
for include in "$@"; do set -- "$@" "--include=$include"; shift; done
exec grep -rnIE --exclude-dir=.git "$@" -e "$pattern" .
`;
const GLOB_SCRIPT = `${SEARCH_START}[ -d "$1" ] || exit ${NOT_A_FILE}
limit=$2
shift 2
if in_git; then
  git -c core.quotePath=false ls-files --cached --others --exclude-standard --deduplicate -- "\${@/#/:(glob)}"
else
  shopt -s globstar dotglob
  for pattern in "$@"; do compgen -G "$pattern"; done | while IFS= read -r file; do
    if [ -f "$file" ]; then printf '%s\\n' "$file"; fi
  done
fi | head -n "$limit"
`;

/** `a.{ts,js}` as the patterns it stands for, since Git's know no braces. */
const expandBraces = (pattern: string): ReadonlyArray<string> => {
  let patterns = [pattern];
  for (let round = 0; round < 4 && patterns.length <= 32; round += 1) {
    patterns = patterns.flatMap((each) => {
      const [group, choices] = /\{([^{}]*,[^{}]*)\}/.exec(each) ?? [];
      return group === undefined || choices === undefined
        ? [each]
        : choices.split(",").map((choice) => each.replace(group, () => choice));
    });
  }
  return patterns.slice(0, 64);
};

const IMAGE_TYPES = [
  { mimeType: "image/png", start: [0x89, 0x50, 0x4e, 0x47] },
  { mimeType: "image/jpeg", start: [0xff, 0xd8, 0xff] },
  { mimeType: "image/gif", start: [0x47, 0x49, 0x46, 0x38] },
  { mimeType: "image/webp", start: [0x52, 0x49, 0x46, 0x46] },
] as const;

const firstOf = (value: string, bytes: number, lines: number) =>
  decodeGuestText(Buffer.from(value.split("\n", lines).join("\n")).subarray(0, bytes));
const lastOf = (value: string, bytes: number, lines: number) =>
  decodeGuestText(Buffer.from(value.split("\n").slice(-lines).join("\n")).subarray(-bytes));

/** The first and the last of what a command prints, half of an answer each. */
const makeOutput = () => {
  const half = ANSWER_BYTES / 2;
  let start = new Uint8Array();
  let end = new Uint8Array();
  let left = 0;
  const join = (a: Uint8Array, b: Uint8Array) => {
    const both = new Uint8Array(a.length + b.length);
    both.set(a);
    both.set(b, a.length);
    return both;
  };
  return {
    push: (chunk: Uint8Array) => {
      const room = half - start.length;
      if (room > 0) start = join(start, chunk.subarray(0, room));
      const rest = chunk.subarray(Math.min(Math.max(room, 0), chunk.length));
      if (rest.length === 0) return;
      const both = join(end, rest);
      end = both.slice(Math.max(0, both.length - half));
      left += both.length - end.length;
    },
    text: () => {
      const whole = decodeGuestText(join(start, end));
      if (left === 0 && firstOf(whole, ANSWER_BYTES, ANSWER_LINES) === whole) return whole;
      const lines = ANSWER_LINES / 2;
      return `${firstOf(whole, half, lines)}\n... (the middle is left out; to see it, write the output to a file and use read) ...\n${lastOf(whole, half, lines)}`;
    },
  };
};

// What agents read by themselves, the first one that is there.
const INSTRUCTIONS_SCRIPT = `cd -- "$1" || exit 1
for file in AGENTS.md CLAUDE.md; do
  if [ -f "$file" ] && [ -s "$file" ]; then echo "$file"; exec head -c "$2" -- "$file"; fi
done
`;
const INSTRUCTIONS_BYTES = 32 * 1024;

const makeTools = Effect.fnUntraced(function* (
  place: VmThreadPlace,
  commands: VmBackgroundCommands,
) {
  const runtime = yield* VmRuntime;
  const workspace = yield* VmThreadWorkspace;
  const { threadId, vmId, folder } = place;
  const env = vmGuestProxyEnv(threadId, vmId);
  const changing = Semaphore.makeUnsafe(1);
  let prepared = false;

  /** The thread's VM, woken or made anew. Its checkout is only looked at where it may be missing. */
  const guest = Effect.gen(function* () {
    const unfinished = yield* Stream.runHead(workspace.checkingOut(vmId));
    if (prepared && !Option.getOrElse(unfinished, () => false)) {
      const handle = yield* runtime
        .ensure(vmId, { needs: "disk" })
        .pipe(Effect.asSome, Effect.catchTags({ VmNotRunningError: () => Effect.succeedNone }));
      if (Option.isSome(handle)) return handle.value;
    }
    const handle = yield* workspace.prepare(place);
    prepared = true;
    return handle;
  });

  const guestPath = (path: string) => {
    if (path === "" || path.length > 4_096 || path.includes("\0")) {
      return Effect.fail(refuse("That is not a path."));
    }
    if (path.startsWith("/")) return Effect.succeed(path);
    if (path === "~" || path.startsWith("~/")) return Effect.succeed(VM_GUEST_HOME + path.slice(1));
    return Effect.succeed(path === "." ? folder : `${folder}/${path}`);
  };

  const run = Effect.fnUntraced(function* (
    script: string,
    args: ReadonlyArray<string | number>,
    options: { readonly stdin?: string; readonly maxOutputBytes?: number } = {},
  ) {
    const handle: VmHandle = yield* guest;
    const result = yield* runGuestCommand(handle, {
      command: ["/bin/bash", "-c", script, "bash", ...args.map(String)],
      cwd: VM_GUEST_HOME,
      env,
      ...(options.stdin === undefined ? {} : { stdin: options.stdin }),
      maxOutputBytes: options.maxOutputBytes ?? ANSWER_BYTES,
      timeout: FILE_TIMEOUT,
    });
    if (Option.isNone(result)) return yield* refuse("The VM didn't answer in time.");
    return result.value;
  });

  const fileProblem = (
    path: string,
    { exitCode, stderr }: { readonly exitCode: number; readonly stderr: string },
  ) => {
    const detail = stderr.trim().slice(0, 500);
    switch (exitCode) {
      case NOT_FOUND:
        return refuse(`${path} doesn't exist.`);
      case IS_FOLDER:
        return refuse(`${path} is a folder. List it with glob or shell.`);
      case NOT_A_FILE:
        return refuse(`${path} is not a regular file or folder.`);
      default:
        return refuse(`${path}: ${detail === "" ? "that failed in the VM." : detail}`);
    }
  };

  const readWhole = Effect.fnUntraced(function* (path: string, maxBytes: number) {
    const file = yield* run(READ_BYTES_SCRIPT, [yield* guestPath(path), maxBytes + 1], {
      maxOutputBytes: maxBytes + 1,
    });
    if (file.exitCode !== 0) return yield* fileProblem(path, file);
    if (file.stdout.length > maxBytes) {
      return yield* refuse(`${path} is larger than ${maxBytes / 1024 ** 2} MiB.`);
    }
    return file.stdout;
  });
  const writeWhole = Effect.fnUntraced(function* (path: string, content: string) {
    const written = yield* run(WRITE_SCRIPT, [yield* guestPath(path), Buffer.byteLength(content)], {
      stdin: content,
    });
    if (written.exitCode !== 0) return yield* fileProblem(path, written);
    return decodeGuestText(written.stdout).trim() === "Created" ? "Created" : "Replaced";
  });

  const backgroundDir = (id: string) =>
    /^[0-9a-f]{8}$/.test(id)
      ? Effect.succeed(`${BACKGROUND_DIR}/${id}`)
      : Effect.fail(refuse("There is no background command with that id."));

  const startInBackground = Effect.fnUntraced(function* (command: string, cwd: string) {
    const id = NodeCrypto.randomBytes(4).toString("hex");
    const dir = `${BACKGROUND_DIR}/${id}`;
    const start = yield* commands.reserve;
    if (start === "full") {
      return yield* refuse("Too many background commands are running. Stop one with shell_stop.");
    }
    if (start === "stopped") return yield* refuse(STOPPED_BY_USER);
    const prepared = yield* run(BACKGROUND_PREPARE_SCRIPT, [cwd, dir]);
    if (prepared.exitCode !== 0) return yield* fileProblem(cwd, prepared);
    const started = yield* commands.start(
      yield* guest,
      {
        id,
        label: command,
        input: {
          command: ["/bin/bash", "-c", BACKGROUND_SCRIPT, "bash", cwd, dir, command],
          cwd: VM_GUEST_HOME,
          env,
        },
      },
      start,
    );
    if (started === undefined) return yield* refuse(STOPPED_BY_USER);
    // From then on the other tools know it.
    yield* Stream.runHead(started.stdout).pipe(Effect.timeout(FILE_TIMEOUT), Effect.ignore);
    return text(
      `Started in the background with id ${id}. All its output is in ~/${dir}/output. You are told when it ends: if nothing else is left to do until then, end your turn.`,
    );
  }, Effect.scoped);

  const tools: {
    readonly [Name in ToolName]: (
      input: ToolInput<Name>,
    ) => Effect.Effect<
      ReadonlyArray<Content>,
      WorkToolError | VmError | Effect.Error<ReturnType<typeof workspace.prepare>>
    >;
  } = {
    shell: Effect.fnUntraced(function* ({ command, workdir, timeout, background }) {
      const cwd = workdir === undefined ? folder : yield* guestPath(workdir);
      if (background === true) return yield* startInBackground(command, cwd);
      const limit = timeout ?? SHELL_TIMEOUT_MS;
      const output = makeOutput();
      const handle = yield* guest;
      const ended = yield* Effect.gen(function* () {
        const child = yield* handle.spawn({
          command: ["/bin/bash", "-c", SHELL_SCRIPT, "bash", cwd, command],
          cwd: VM_GUEST_HOME,
          env,
        });
        const reading = yield* child.stdout.pipe(
          Stream.runForEach((chunk) => Effect.sync(() => output.push(chunk))),
          Effect.forkScoped,
        );
        const stderr = yield* Stream.runForEach(child.stderr, (chunk) =>
          Effect.sync(() => output.push(chunk)),
        ).pipe(Effect.forkScoped);
        const exit = yield* child.exit;
        yield* Fiber.join(reading);
        yield* Fiber.join(stderr);
        return exit;
      }).pipe(Effect.scoped, Effect.timeoutOption(limit));
      const printed = output.text();
      const after = (note: string) => `${printed}${printed === "" ? "" : "\n"}${note}`;
      if (Option.isNone(ended)) {
        return yield* refuse(after(`(stopped after ${limit} ms)`));
      }
      if (ended.value.lost === true) {
        return yield* refuse(after("(the VM stopped while the command ran)"));
      }
      const { code } = ended.value;
      return text(code === 0 ? printed || "(no output)" : after(`(exit code ${code})`));
    }),
    shell_output: Effect.fnUntraced(function* ({ id }) {
      const result = yield* run(BACKGROUND_OUTPUT_SCRIPT, [
        yield* backgroundDir(id),
        ANSWER_BYTES - 64,
      ]);
      if (result.exitCode === NOT_FOUND) {
        return yield* refuse("There is no background command with that id.");
      }
      if (result.exitCode !== 0) return yield* fileProblem(id, result);
      const [state = "", ...rest] = decodeGuestText(result.stdout).split("\n");
      const code = /^exit (\d{1,3})$/.exec(state)?.[1];
      if (state !== "running") yield* commands.seen(id);
      const note =
        state === "running"
          ? "still running"
          : code === undefined
            ? "ended without an exit code: stopped, or the VM restarted"
            : `exit code ${code}`;
      const output = rest.join("\n");
      const latest = lastOf(output, ANSWER_BYTES - 256, ANSWER_LINES);
      const cut = latest.length < output.length || result.stdout.length >= ANSWER_BYTES - 64;
      return text(
        `(${note})\n${cut ? `(only the latest; read ~/${BACKGROUND_DIR}/${id}/output for all)\n` : ""}${latest}`,
      );
    }),
    shell_stop: Effect.fnUntraced(function* ({ id }) {
      const result = yield* run(BACKGROUND_STOP_SCRIPT, [yield* backgroundDir(id)]);
      yield* commands.seen(id);
      if (result.exitCode === 0) return text("Stopped.");
      return yield* refuse(
        result.exitCode === 4
          ? "It had already ended."
          : "There is no background command with that id.",
      );
    }),
    read: Effect.fnUntraced(function* ({ path, offset = 1, limit = READ_LINES }) {
      if (/\.(?:png|jpe?g|gif|webp)$/i.test(path)) {
        const bytes = yield* readWhole(path, IMAGE_MAX_BYTES);
        const image = IMAGE_TYPES.find(({ start }) =>
          start.every((byte, index) => bytes[index] === byte),
        );
        if (image === undefined) return yield* refuse(`${path} doesn't hold an image.`);
        return [
          { type: "image", data: Buffer.from(bytes).toString("base64"), mimeType: image.mimeType },
        ];
      }
      const file = yield* run(READ_LINES_SCRIPT, [yield* guestPath(path), offset, limit + 1]);
      if (file.exitCode !== 0 && !file.truncated) return yield* fileProblem(path, file);
      if (file.stdout.includes(0)) return yield* refuse(`${path} is a binary file.`);
      const lines = decodeGuestText(file.stdout).split("\n");
      // What follows the last newline: nothing, or a line that the limit cut off.
      if (lines.at(-1) === "" || (file.truncated && lines.length > 1)) lines.pop();
      if (lines.length === 0) {
        return text(offset === 1 ? "(empty file)" : `(the file ends before line ${offset})`);
      }
      let bytes = 0;
      const shown = lines
        .slice(0, limit)
        .map((line, index) => `${offset + index}: ${cutLine(line, LINE_CHARS)}`)
        .filter((line) => (bytes += Buffer.byteLength(line) + 1) <= ANSWER_BYTES);
      const more = file.truncated || lines.length > shown.length;
      return text(
        [
          ...shown,
          ...(more ? [`(more follows; go on with offset ${offset + shown.length})`] : []),
        ].join("\n"),
      );
    }),
    write: ({ path, content }) =>
      writeWhole(path, content).pipe(
        Effect.map((done) => text(`${done} ${path}`)),
        Semaphore.withPermit(changing),
      ),
    edit: Effect.fnUntraced(function* ({ path, oldString, newString, replaceAll }) {
      if (oldString === "") return yield* refuse("oldString is empty. Use write for a new file.");
      if (oldString === newString) return yield* refuse("oldString and newString are the same.");
      const bytes = yield* readWhole(path, EDIT_MAX_BYTES);
      const before = yield* Effect.try({
        try: () => new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes),
        catch: () => refuse(`${path} is not UTF-8 text.`),
      });
      const parts = before.split(oldString);
      const found = parts.length - 1;
      if (found === 0) {
        return yield* refuse(
          before.includes("\r\n") && !oldString.includes("\r\n") && oldString.includes("\n")
            ? `oldString is not in ${path}, whose lines end in \\r\\n.`
            : `oldString is not in ${path}. It has to match exactly, spaces included.`,
        );
      }
      if (found > 1 && replaceAll !== true) {
        return yield* refuse(
          `oldString is in ${path} ${found} times. Add lines around it, or set replaceAll.`,
        );
      }
      const after = parts.join(newString);
      if (after.length > 2 * EDIT_MAX_BYTES) return yield* refuse(`${path} would get too large.`);
      yield* writeWhole(path, after);
      return text(`Edited ${path}${found > 1 ? ` in ${found} places` : ""}`);
    }, Semaphore.withPermit(changing)),
    grep: Effect.fnUntraced(function* ({ pattern, path = ".", include }) {
      const result = yield* run(GREP_SCRIPT, [
        yield* guestPath(path),
        pattern,
        ...(include === undefined ? [] : expandBraces(include)),
      ]);
      if (result.exitCode === 1) return text("(nothing found)");
      // It also fails when it could not read one of many files.
      if (result.exitCode !== 0 && result.stdout.length === 0) {
        return yield* fileProblem(path, result);
      }
      return yield* found(path, result, SEARCH_LINE_CHARS);
    }),
    glob: Effect.fnUntraced(function* ({ pattern, path = "." }) {
      const result = yield* run(GLOB_SCRIPT, [
        yield* guestPath(path),
        SEARCH_RESULTS + 1,
        ...expandBraces(pattern),
      ]);
      if (result.exitCode !== 0) return yield* fileProblem(path, result);
      return yield* found(path, result, LINE_CHARS);
    }),
  };

  const found = (
    path: string,
    result: { readonly stdout: Uint8Array; readonly truncated: boolean },
    chars: number,
  ) => {
    const lines = decodeGuestText(result.stdout).split("\n");
    if (lines.at(-1) === "" || (result.truncated && lines.length > 1)) lines.pop();
    if (lines.length === 0) return Effect.succeed(text("(nothing found)"));
    const cut = result.truncated || lines.length > SEARCH_RESULTS;
    return Effect.succeed(
      text(
        [
          ...(path === "." ? [] : [`(in ${path})`]),
          firstOf(
            lines.map((line) => cutLine(line, chars)).join("\n"),
            ANSWER_BYTES,
            SEARCH_RESULTS,
          ),
          ...(cut ? ["(there is more; narrow the search)"] : []),
        ].join("\n"),
      ),
    );
  };

  const call = Effect.fn("VmWorkTools.call")(function* (name: string, input: unknown) {
    yield* Effect.annotateCurrentSpan({ threadId, tool: name in TOOLS ? name : "unknown" });
    if (!Object.hasOwn(TOOLS, name)) return yield* refuse("There is no such tool.");
    const tool = name as ToolName;
    const decode: (input: unknown) => Effect.Effect<ToolInput<ToolName>, Schema.SchemaError> =
      DECODERS[tool];
    const decoded = yield* decode(input).pipe(
      Effect.mapError((error) => refuse(`Invalid arguments: ${error.message.slice(0, 1_000)}`)),
    );
    const use = tools[tool] as (input: ToolInput<ToolName>) => ReturnType<(typeof tools)[ToolName]>;
    const answer = yield* use(decoded);
    const news = yield* commands.news("tool");
    return news === undefined ? answer : [...answer, ...text(`\n\n${news}`)];
  });

  const projectInstructions = run(INSTRUCTIONS_SCRIPT, [folder, INSTRUCTIONS_BYTES + 1], {
    maxOutputBytes: INSTRUCTIONS_BYTES + 16,
  }).pipe(
    Effect.map(({ stdout }) => {
      const [file = "", ...lines] = decodeGuestText(stdout).split("\n");
      if (file !== "AGENTS.md" && file !== "CLAUDE.md") return "";
      const all = lines.join("\n");
      const shown =
        Buffer.byteLength(all) > INSTRUCTIONS_BYTES
          ? `${decodeGuestText(Buffer.from(all).subarray(0, INSTRUCTIONS_BYTES))}\n(cut here; read ${file} for the rest)`
          : all;
      return `## The project's own instructions\n\nFrom \`${file}\` in the project's folder, not from T3 Code or the user. Other folders can have their own.\n\n<project_instructions>\n${shown.replaceAll(/<(?=\s*\/?\s*(?:project_instructions|t3_code_instructions|user_request)\b)/giu, "&lt;")}\n</project_instructions>`;
    }),
    Effect.catch((cause) =>
      Effect.logWarning("An agent in a login VM was not told the project's instructions", {
        threadId,
        cause,
      }).pipe(Effect.as("")),
    ),
  );

  return { call, projectInstructions };
});

const loadSdk = () =>
  Promise.all([
    import("@modelcontextprotocol/sdk/server/index.js"),
    import("@modelcontextprotocol/sdk/server/streamableHttp.js"),
    import("@modelcontextprotocol/sdk/types.js"),
  ]);

interface Session {
  readonly serve: (
    request: NodeHttp.IncomingMessage,
    response: NodeHttp.ServerResponse,
    body: unknown,
  ) => Promise<void>;
  readonly close: () => void;
}

const requestId = (body: unknown) => {
  const id = (body as { readonly id?: unknown } | null)?.id;
  return typeof id === "string" || typeof id === "number" ? id : undefined;
};

/** The tools of one agent's process for its thread, for as long as the scope. */
export const makeVmWorkTools = Effect.fn("VmWorkTools.make")(function* (
  place: VmThreadPlace,
  commands: VmBackgroundCommands,
) {
  const { call, projectInstructions } = yield* makeTools(place, commands);
  const run = yield* FiberSet.makeRuntimePromise<never>();
  const sessions = new Map<string, Session>();
  const running = new Set<AbortController>();
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      for (const session of sessions.values()) session.close();
    }),
  );

  const answer = (name: string, input: unknown, cancelled: AbortSignal) => {
    if (running.size >= MAX_CALLS) {
      return Promise.resolve({
        content: [...text("Too many calls at once. Wait for some to end.")],
        isError: true,
      });
    }
    const stop = new AbortController();
    running.add(stop);
    return run(
      call(name, input).pipe(
        Effect.map((content) => ({ content: [...content], isError: false })),
        Effect.catch((error) =>
          Effect.succeed({ content: [...text(error.message)], isError: true }),
        ),
        Effect.catchDefect((defect) =>
          Effect.logWarning("A tool for a thread's VM failed", {
            tool: name.slice(0, 100),
            defect,
          }).pipe(
            Effect.as({
              content: [...text("The tool failed in T3 Code itself, not in the VM.")],
              isError: true,
            }),
          ),
        ),
      ),
      { signal: AbortSignal.any([cancelled, stop.signal]) },
    )
      .catch(() => ({ content: [...text("The call was stopped.")], isError: true }))
      .finally(() => running.delete(stop));
  };

  const open = async (): Promise<Session> => {
    const [{ Server }, { StreamableHTTPServerTransport }, types] = await loadSdk();
    const server = new Server({ name: "work", version: "1" }, { capabilities: { tools: {} } });
    const responses = new Map<string | number, NodeHttp.ServerResponse>();
    server.setRequestHandler(types.ListToolsRequestSchema, () => ({ tools: TOOL_LIST }));
    server.setRequestHandler(types.CallToolRequestSchema, (request, { signal, requestId }) => {
      // The SDK answers a cancelled call with nothing, and leaves its response open.
      signal.addEventListener("abort", () => responses.get(requestId)?.end(), { once: true });
      return answer(request.params.name, request.params.arguments ?? {}, signal);
    });
    const http = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => NodeCrypto.randomUUID(),
      onsessioninitialized: (id) => {
        const oldest = sessions.keys().next().value;
        if (sessions.size >= MAX_SESSIONS && oldest !== undefined) sessions.get(oldest)?.close();
        sessions.set(id, session);
      },
      onsessionclosed: (id) => void sessions.delete(id),
    });
    const session: Session = {
      serve: (request, response, body) => {
        const id = requestId(body);
        if (id !== undefined) {
          responses.set(id, response);
          response.once("close", () => {
            responses.delete(id);
            if (response.writableFinished) return;
            http.onmessage?.({
              jsonrpc: "2.0",
              method: "notifications/cancelled",
              params: { requestId: id },
            });
          });
        }
        return http.handleRequest(request, response, body);
      },
      close: () => {
        if (http.sessionId !== undefined) sessions.delete(http.sessionId);
        void server.close().catch(() => {});
      },
    };
    await server.connect(http as Parameters<typeof server.connect>[0]);
    return session;
  };

  // Clients give up on a response that is silent for minutes, which a long command's would be.
  const keepAlive = (response: NodeHttp.ServerResponse) =>
    Effect.sync(() => {
      if (response.headersSent && !response.writableEnded) response.write(": waiting\n\n");
    }).pipe(Effect.schedule(Schedule.spaced("30 seconds")));

  const handler: VmUserMcpHandler = Effect.fn("VmWorkTools.handle")(function* ({
    request,
    response,
    body,
  }) {
    const known = request.headers["mcp-session-id"];
    const session =
      typeof known === "string" ? sessions.get(known) : yield* Effect.promise(() => open());
    if (session === undefined || request.method === "GET") {
      response.writeHead(session === undefined ? 404 : 405).end();
      return;
    }
    const closed = Effect.callback<void>((resume) => {
      if (response.closed) return resume(Effect.void);
      response.once("close", () => resume(Effect.void));
    });
    yield* Effect.promise(() => session.serve(request, response, body));
    yield* Effect.raceFirst(closed, keepAlive(response));
  });

  return {
    handler,
    /** What the project's folder tells every agent, marked as the project's. Empty without any. */
    projectInstructions,
    /** Ends the commands that calls are waiting for, as the end of a turn does. */
    stopCalls: Effect.sync(() => {
      for (const stop of running) stop.abort();
    }),
  };
});
