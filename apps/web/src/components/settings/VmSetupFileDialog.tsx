import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { approvalTextParts } from "@t3tools/client-runtime/state/thread-requests";
import { addVmSetup } from "@t3tools/client-runtime/vm-setup-suggestions";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { F10_PROJECT_FILE_NAME } from "@t3tools/contracts/f10ProjectFile";
import type { VmSetup } from "@t3tools/contracts/vm";
import {
  f10VmSetupSection,
  parseF10ProjectFile,
  replaceF10VmSetup,
} from "@t3tools/shared/f10ProjectFile";
import { parseDiffFromFile } from "@pierre/diffs";
import { FileDiff } from "@pierre/diffs/react";
import * as Result from "effect/Result";
import { T, useGT, useMessages, Var } from "gt-react";
import { useState } from "react";

import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { useRenderedAppearance } from "../../hooks/useTheme";
import { useDiffThemeName } from "../../lib/diffRendering";
import { PREFERRED_HIGHLIGHTER } from "../../lib/syntaxHighlighting";
import { projectEnvironment } from "../../state/projects";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { toastManager } from "../ui/toast";
import { readProjectFile } from "./vmSetupProjectFileRead";

export interface VmSetupFileDraft {
  /** The file as it was read. Null when there is none. */
  readonly before: string | null;
  readonly setup: VmSetup;
  /** From the Setup fields, it replaces the setup the file has. A suggestion goes after that. */
  readonly fromFields: boolean;
}

/** Characters a screen doesn't draw, or that reorder the text beside them, by name. */
function visibleText(text: string): string {
  const all = Number.POSITIVE_INFINITY;
  return approvalTextParts(text.replaceAll("\r\n", "\n"), {
    length: all,
    namedRuns: all,
    tailLength: 0,
    tailNamedRuns: 0,
  })
    .parts.map((part) => (part.named ? `‹${part.text}›` : part.text))
    .join("");
}

interface SetupChange {
  /** The file with the setup in it. Null when it has all of that already. */
  readonly after: string | null;
}

function changeOf(
  before: string,
  { setup, fromFields }: VmSetupFileDraft,
): Result.Result<SetupChange, string> {
  return Result.flatMap(
    parseF10ProjectFile(before),
    ({ vmSetup }): Result.Result<SetupChange, string> => {
      const current = { copy: vmSetup?.copy ?? [], run: vmSetup?.run ?? "" };
      const next = fromFields ? setup : addVmSetup(current, setup);
      // As the file would hold them: it keeps no spaces at the end of a line.
      return f10VmSetupSection(next) === f10VmSetupSection(current)
        ? Result.succeed({ after: null })
        : Result.map(replaceF10VmSetup(before, next), (after) => ({ after }));
    },
  );
}

/** Shows what adding a setup changes in the project folder's `.f10code.yaml`, then writes it. */
export function VmSetupFileDialog({
  environmentId,
  workspaceRoot,
  hasRemote,
  draft,
  onClearFields,
  onClose,
}: {
  environmentId: EnvironmentId;
  workspaceRoot: string;
  hasRemote: boolean;
  draft: VmSetupFileDraft;
  /** Null when the setup isn't from the fields, or this connection can't change them. */
  onClearFields: (() => void) | null;
  onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const [before, setBefore] = useState(draft.before);
  const [open, setOpen] = useState(true);
  const [writing, setWriting] = useState(false);
  const [clears, setClears] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const writeFile = useAtomCommand(projectEnvironment.writeFile, { reportFailure: false });
  const change = changeOf(before ?? "", draft);
  const after = Result.isSuccess(change) ? change.success.after : null;

  const write = async (contents: string) => {
    setWriting(true);
    setProblem(null);
    const read = await readProjectFile(environmentId, workspaceRoot, F10_PROJECT_FILE_NAME);
    if (read._tag === "Failure") {
      setProblem(thrownErrorMessage(squashAtomCommandFailure(read), m));
      setWriting(false);
      return;
    }
    const now = read.value.exists === false ? null : read.value.contents;
    if (now !== before) {
      setBefore(now);
      setProblem(gt`The file changed in the meantime. Check it again.`);
      setWriting(false);
      return;
    }
    const written = await writeFile({
      environmentId,
      input: { cwd: workspaceRoot, relativePath: F10_PROJECT_FILE_NAME, contents },
    });
    setWriting(false);
    if (written._tag === "Failure") {
      if (!isAtomCommandInterrupted(written)) {
        setProblem(thrownErrorMessage(squashAtomCommandFailure(written), m));
      }
      return;
    }
    // The settings page shows what the file holds now.
    void readProjectFile(environmentId, workspaceRoot, F10_PROJECT_FILE_NAME);
    if (clears) onClearFields?.();
    toastManager.add({
      type: "success",
      title: gt`Wrote .f10code.yaml`,
      description: hasRemote
        ? gt`Commit and push it to use it. Or start a thread with your uncommitted changes included, and ask its agent to.`
        : gt`Commit it to use it.`,
    });
    setOpen(false);
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!writing) setOpen(next);
      }}
      onOpenChangeComplete={(next) => {
        if (!next) onClose();
      }}
    >
      <DialogPopup className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>
            {before === null ? gt`Create .f10code.yaml` : gt`Change .f10code.yaml`}
          </DialogTitle>
          <DialogDescription className="wrap-anywhere">
            <T>
              In <Var>{workspaceRoot}</Var>
            </T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          {problem === null ? null : (
            <p role="alert" className="text-sm text-destructive">
              {problem}
            </p>
          )}
          {Result.isFailure(change) ? (
            <RefusedChange reason={change.failure} setup={draft.setup} />
          ) : after === null ? (
            <p className="text-sm">
              {onClearFields === null ? (
                <T>The file has this setup already.</T>
              ) : (
                <T>
                  The file has this setup already. Once new threads start from a commit with it, you
                  can clear the Setup fields, so the commands don't run twice.
                </T>
              )}
            </p>
          ) : (
            <>
              <FileChange before={before ?? ""} after={after} />
              <p className="text-sm text-muted-foreground">
                {hasRemote ? (
                  <T>
                    Threads read this file from the commit they start from, not from this folder. It
                    counts once you commit and push it, and only for new threads.
                  </T>
                ) : (
                  <T>
                    Threads read this file from the commit they start from, not from this folder. It
                    counts once you commit it, and only for new threads.
                  </T>
                )}
              </p>
              {onClearFields === null ? null : (
                <label className="flex items-start gap-2.5 text-sm">
                  <Checkbox
                    className="mt-0.5"
                    checked={clears}
                    disabled={writing}
                    onCheckedChange={(checked) => setClears(checked === true)}
                  />
                  <span className="space-y-1">
                    <span className="block">
                      <T>Clear the Setup fields</T>
                    </span>
                    <span className="block text-xs text-muted-foreground">
                      {hasRemote ? (
                        <T>
                          Otherwise the commands run twice once the file is in use. If you clear the
                          fields now, new threads don't get these commands until you push the file.
                          You can also clear them later.
                        </T>
                      ) : (
                        <T>
                          Otherwise the commands run twice once the file is in use. If you clear the
                          fields now, new threads don't get these commands until you commit the
                          file. You can also clear them later.
                        </T>
                      )}
                    </span>
                  </span>
                </label>
              )}
            </>
          )}
        </DialogPanel>
        <DialogFooter>
          <Button variant="outline" disabled={writing} onClick={() => setOpen(false)}>
            {after === null ? gt({ context: "button, closes the dialog" })`Close` : gt`Cancel`}
          </Button>
          {after === null ? null : (
            <Button disabled={writing} aria-busy={writing} onClick={() => void write(after)}>
              {writing ? gt`Writing…` : gt`Write file`}
            </Button>
          )}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

function FileChange({ before, after }: { before: string; after: string }) {
  const gt = useGT();
  const theme = useDiffThemeName(useRenderedAppearance());
  const shown = { before: visibleText(before), after: visibleText(after) };
  const hides = shown.after !== after.replaceAll("\r\n", "\n");
  return (
    <>
      <div
        role="group"
        aria-label={gt`Changes to .f10code.yaml`}
        className="max-h-96 overflow-auto rounded-lg border text-xs"
      >
        <FileDiff
          fileDiff={parseDiffFromFile(
            { name: F10_PROJECT_FILE_NAME, contents: shown.before },
            { name: F10_PROJECT_FILE_NAME, contents: shown.after },
          )}
          options={{
            diffStyle: "unified",
            theme,
            overflow: "wrap",
            preferredHighlighter: PREFERRED_HIGHLIGHTER,
          }}
        />
      </div>
      {hides ? (
        <p className="text-sm text-warning-foreground">
          <T>
            The file has characters that aren't normally visible. They are shown by name, such as{" "}
            <code>‹U+202E›</code>.
          </T>
        </p>
      ) : null}
    </>
  );
}

function RefusedChange({ reason, setup }: { reason: string; setup: VmSetup }) {
  const { copyToClipboard, isCopied } = useCopyToClipboard();
  const section = f10VmSetupSection(setup);
  return (
    <>
      <p className="text-sm text-destructive">
        <T>
          T3 Code leaves this file as it is, because it can't change it safely. <Var>{reason}</Var>
        </T>
      </p>
      <div className="flex items-center justify-between gap-3">
        <p className="text-sm text-muted-foreground">
          <T>You can add the setup to it yourself:</T>
        </p>
        <Button size="sm" variant="outline" onClick={() => copyToClipboard(section)}>
          {isCopied ? <T>Copied</T> : <T context="verb, to the clipboard">Copy</T>}
        </Button>
      </div>
      <pre className="max-h-72 overflow-auto rounded-lg border px-3 py-2 font-mono text-xs whitespace-pre-wrap wrap-anywhere">
        {visibleText(section)}
      </pre>
    </>
  );
}
