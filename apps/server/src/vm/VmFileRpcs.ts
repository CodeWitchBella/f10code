/**
 * The file RPCs for a VM thread. Its `cwd` names the thread, never a host folder, so these wrap
 * the host's handlers and keep such a `cwd` from reaching them.
 */
import type { FilesystemBrowseInput } from "@t3tools/contracts/filesystem";
import {
  ProjectListEntriesError,
  type ProjectListEntriesInput,
  type ProjectListEntriesResult,
  type ProjectListIgnoredFilesInput,
  type ProjectListIgnoredFilesResult,
  ProjectReadFileError,
  type ProjectReadFileInput,
  type ProjectReadFileResult,
  ProjectSearchContentsError,
  type ProjectSearchContentsInput,
  type ProjectSearchContentsResult,
  ProjectSearchEntriesError,
  type ProjectSearchEntriesInput,
  type ProjectSearchEntriesResult,
  ProjectWriteFileError,
  type ProjectWriteFileInput,
  type ProjectWriteFileResult,
} from "@t3tools/contracts/project";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { vmWorkspaceThreadId } from "@t3tools/contracts/vm";
import * as Effect from "effect/Effect";

import type * as VmWorkspaceFiles from "./VmWorkspaceFiles.ts";

type Files = VmWorkspaceFiles.VmWorkspaceFilesShape;
type Handler<Input, Result, Failure> = (input: Input) => Effect.Effect<Result, Failure>;

/** A guest's failure, with its message in place of one naming the `cwd` key. */
const vmFailure = <F extends string>(error: { readonly failure: F; readonly message: string }) => ({
  failure: error.failure,
  message: error.message,
});

export const listEntries = (
  vmFiles: Files,
  host: {
    readonly [WS_METHODS.projectsListEntries]: Handler<
      ProjectListEntriesInput,
      ProjectListEntriesResult,
      ProjectListEntriesError
    >;
  },
) => ({
  [WS_METHODS.projectsListEntries]: (input: ProjectListEntriesInput) => {
    const threadId = vmWorkspaceThreadId(input.cwd);
    if (threadId === undefined) return host[WS_METHODS.projectsListEntries](input);
    return vmFiles
      .list(threadId, input)
      .pipe(
        Effect.mapError(
          (cause) => new ProjectListEntriesError({ cwd: input.cwd, ...vmFailure(cause), cause }),
        ),
      );
  },
});

export const files = <Browsed, BrowseError>(
  vmFiles: Files,
  host: {
    readonly [WS_METHODS.projectsSearchEntries]: Handler<
      ProjectSearchEntriesInput,
      ProjectSearchEntriesResult,
      ProjectSearchEntriesError
    >;
    readonly [WS_METHODS.projectsSearchContents]: Handler<
      ProjectSearchContentsInput,
      ProjectSearchContentsResult,
      ProjectSearchContentsError
    >;
    readonly [WS_METHODS.projectsListIgnoredFiles]: Handler<
      ProjectListIgnoredFilesInput,
      ProjectListIgnoredFilesResult,
      ProjectListEntriesError
    >;
    readonly [WS_METHODS.projectsReadFile]: Handler<
      ProjectReadFileInput,
      ProjectReadFileResult,
      ProjectReadFileError
    >;
    readonly [WS_METHODS.projectsWriteFile]: Handler<
      ProjectWriteFileInput,
      ProjectWriteFileResult,
      ProjectWriteFileError
    >;
    readonly [WS_METHODS.filesystemBrowse]: Handler<FilesystemBrowseInput, Browsed, BrowseError>;
  },
) => ({
  [WS_METHODS.projectsSearchEntries]: (input: ProjectSearchEntriesInput) => {
    const threadId = vmWorkspaceThreadId(input.cwd);
    if (threadId === undefined) return host[WS_METHODS.projectsSearchEntries](input);
    return vmFiles.search(threadId, input).pipe(
      Effect.mapError(
        (cause) =>
          new ProjectSearchEntriesError({
            cwd: input.cwd,
            queryLength: input.query.length,
            limit: input.limit,
            ...vmFailure(cause),
            cause,
          }),
      ),
    );
  },
  [WS_METHODS.projectsSearchContents]: (input: ProjectSearchContentsInput) => {
    const threadId = vmWorkspaceThreadId(input.cwd);
    if (threadId === undefined) return host[WS_METHODS.projectsSearchContents](input);
    return vmFiles.searchContents(threadId, input).pipe(
      Effect.mapError(
        (cause) =>
          new ProjectSearchContentsError({
            cwd: input.cwd,
            queryLength: input.query.length,
            limit: input.limit,
            ...vmFailure(cause),
            cause,
          }),
      ),
    );
  },
  // Ignored files are offered for copying into a new host worktree; a guest has none to give.
  [WS_METHODS.projectsListIgnoredFiles]: (input: ProjectListIgnoredFilesInput) =>
    vmWorkspaceThreadId(input.cwd) === undefined
      ? host[WS_METHODS.projectsListIgnoredFiles](input)
      : Effect.succeed({ files: [], truncated: false }),
  [WS_METHODS.projectsReadFile]: (input: ProjectReadFileInput) => {
    const threadId = vmWorkspaceThreadId(input.cwd);
    if (threadId === undefined) return host[WS_METHODS.projectsReadFile](input);
    return vmFiles.readFile(threadId, input).pipe(
      Effect.mapError(
        (cause) =>
          new ProjectReadFileError({
            cwd: input.cwd,
            relativePath: input.relativePath,
            ...vmFailure(cause),
            cause,
          }),
      ),
    );
  },
  [WS_METHODS.projectsWriteFile]: (input: ProjectWriteFileInput) =>
    vmWorkspaceThreadId(input.cwd) === undefined
      ? host[WS_METHODS.projectsWriteFile](input)
      : Effect.fail(
          new ProjectWriteFileError({
            cwd: input.cwd,
            relativePath: input.relativePath,
            failure: "workspace_path_outside_root",
            message: "A VM thread's files can't be edited from here. Ask its agent instead.",
          }),
        ),
  [WS_METHODS.filesystemBrowse]: (input: FilesystemBrowseInput) =>
    host[WS_METHODS.filesystemBrowse](
      input.cwd !== undefined && vmWorkspaceThreadId(input.cwd) !== undefined
        ? { partialPath: input.partialPath }
        : input,
    ),
});
