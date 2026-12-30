/**
 * What the in-VM replay answers. Each recording is a model of `Replay in VM (dev)`; each prompt
 * plays its next turn, and each step is one API reply. The guest's real Claude runs the tools, so
 * a step may only use files the thread's repository has or an earlier step made. `<turn>` is the
 * number of the prompt, for files that must be new each time.
 */
export interface ReplayTool {
  readonly name: string;
  readonly input: Readonly<Record<string, unknown>>;
}

export interface ReplayStep {
  /** Before the reply starts. */
  readonly delayMs?: number;
  readonly thinking?: string;
  readonly text?: string;
  readonly tools?: ReadonlyArray<ReplayTool>;
}

export interface Recording {
  readonly id: string;
  readonly name: string;
  /** Text streams at reading pace unless the recording only fills a thread. */
  readonly pace?: "instant";
  readonly turns: ReadonlyArray<ReadonlyArray<ReplayStep>>;
}

const bash = (command: string, description: string): ReplayTool => ({
  name: "Bash",
  input: { command, description },
});
const write = (file: string, content: string): ReplayTool => ({
  name: "Write",
  input: { file_path: `/workspace/${file}`, content },
});
const plan = (...subjects: ReadonlyArray<string>): ReadonlyArray<ReplayTool> =>
  subjects.map((subject) => ({
    name: "TaskCreate",
    input: { subject, description: subject, activeForm: subject },
  }));

const module = (index: number) =>
  Array.from(
    { length: 40 },
    (_, line) =>
      `export const read${index}_${line} = (input: ReadonlyArray<number>) => input.map((value) => value * ${line + 1} + ${index}).filter((value) => value % 3 !== 0);`,
  ).join("\n");

// Long enough to stop the turn or queue a message while it runs.
const SHOWCASE_DELAY_MS = 1500;

const showcase: Recording = {
  id: "showcase",
  name: "Showcase",
  turns: [
    [
      {
        delayMs: SHOWCASE_DELAY_MS,
        thinking:
          "The user wants a short tour. I will look at the repository, add a small helper, run it, and then summarize with some markdown.",
        text: "First a look at what is here.",
        tools: [bash("git log --oneline -3 && ls", "Look at the repository")],
      },
      {
        delayMs: SHOWCASE_DELAY_MS,
        text: "I will add a `clamp` helper in its own module.\n\n",
        tools: [
          write(
            "src/clamp<turn>.mjs",
            "export function clamp(value, min, max) {\n  return Math.min(Math.max(value, min), max);\n}\n",
          ),
        ],
      },
      {
        delayMs: SHOWCASE_DELAY_MS,
        tools: [
          bash(
            `node -e 'import("./src/clamp<turn>.mjs").then(({ clamp }) => console.log(clamp(12, 0, 10), clamp(-3, 0, 10)))'`,
            "Run the helper",
          ),
        ],
      },
      {
        delayMs: SHOWCASE_DELAY_MS,
        text: "## Done\n\nI added `clamp` and it works.\n\n- Looks at the repository first\n- Asks before it writes\n- Runs a real command in the VM\n\n```ts\nclamp(12, 0, 10); // 10\nclamp(-3, 0, 10); // 0\n```\n\n| Step | Tool | Result |\n| --- | --- | --- |\n| Look | `Bash` | read only |\n| Add | `Write` | +3 lines |\n| Run | `Bash` | `10 0` |\n\nThis turn is a replay. It costs nothing, so send it again as often as you need.",
      },
    ],
  ],
};

// Claude offers its task tools here only when the project's `.claude/settings.json` sets
// `"env": { "CLAUDE_CODE_ENABLE_TODO_TOOLS": "1" }`; without it the replay ends at the plan.
const todoList: Recording = {
  id: "todo-list",
  name: "Plan and reads",
  turns: [
    [
      {
        text: "I'll track the three steps and inspect both.",
        tools: plan("Inspect README.md", "Inspect the last commit", "Report completion"),
      },
      {
        tools: [
          { name: "Read", input: { file_path: "/workspace/README.md" } },
          bash("git show --stat HEAD", "Inspect the last commit"),
        ],
      },
      { text: "todo list fixture complete" },
    ],
  ],
};

const approval: Recording = {
  id: "approval",
  name: "Write approval",
  turns: [
    [
      {
        tools: [
          bash(
            "printf 'codex app-server approval fixture' > .codex-probe-write-action.txt",
            "Write probe file",
          ),
        ],
      },
      { text: "Created the requested probe file." },
    ],
  ],
};

const question: Recording = {
  id: "question",
  name: "Question",
  turns: [
    [
      {
        tools: [
          {
            name: "AskUserQuestion",
            input: {
              questions: [
                {
                  question: "Should this fixture prefer strict schemas or UI flexibility?",
                  header: "Fixture",
                  multiSelect: false,
                  options: [
                    {
                      label: "Strict schemas (Recommended)",
                      description: "Reject anything unexpected.",
                    },
                    { label: "UI flexibility", description: "Accept more shapes." },
                  ],
                },
              ],
            },
          },
        ],
      },
      { text: "plan questions fixture complete" },
    ],
  ],
};

const multiTurn: Recording = {
  id: "multi-turn",
  name: "Multi turn",
  turns: [[{ text: "first fixture turn complete" }], [{ text: "second fixture turn complete" }]],
};

const commandOutput: Recording = {
  id: "command-output",
  name: "Command output",
  turns: [
    [
      {
        tools: [
          bash(
            `node -e 'process.stdout.write(JSON.stringify({stdout:"line 1\\n行 2 🚀",stderr:"é warning",interrupted:false,requestId:"keep-me"})+"\\n")'`,
            "Print one JSON line",
          ),
        ],
      },
      { text: "The command printed one JSON line." },
    ],
  ],
};

const benchHeavy: Recording = {
  id: "bench-heavy",
  name: "Heavy turn",
  pace: "instant",
  turns: [
    [
      {
        thinking: "Reading the modules, then editing them and running the checks.",
        tools: Array.from({ length: 6 }, (_, index) =>
          write(`src/heavy<turn>/module${index}.ts`, module(index)),
        ),
      },
      {
        tools: Array.from({ length: 6 }, (_, index) =>
          bash(`cat src/heavy<turn>/module${index}.ts`, `Read module ${index}`),
        ),
      },
      { tools: [bash("wc -l src/heavy<turn>/*.ts", "Run the checks")] },
      { text: "Six modules written, read back and counted." },
    ],
  ],
};

const benchStream: Recording = {
  id: "bench-stream",
  name: "Long stream",
  turns: [
    [
      ...Array.from({ length: 300 }, (_, index) => ({
        delayMs: 1500,
        text: `Step ${index + 1}: the next part of the change reads the module, compares it with the previous step and writes down what moved. Nothing here is hurried, so the thread keeps streaming text and tool rows the way a long agent turn does.\n\n`,
        // A bare `sleep` is refused by the CLI, which offers its own ways to wait.
        tools: [
          bash(
            `node -e 'setTimeout(() => console.log("step ${index} (3 tests)"), 1500)'`,
            `Check step ${index + 1}`,
          ),
        ],
      })),
      { text: "The long stream ended." },
    ],
  ],
};

/** The first one is the default. */
export const RECORDINGS: readonly [Recording, ...ReadonlyArray<Recording>] = [
  showcase,
  todoList,
  approval,
  question,
  multiTurn,
  commandOutput,
  benchHeavy,
  benchStream,
];
