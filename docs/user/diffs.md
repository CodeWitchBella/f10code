# Diffs and workspace files

Inspect changes, browse workspace files, and send line-specific feedback directly to your agent without leaving the thread.

## Diff pane

Once a turn has changed files, open the Diff pane in the right panel (web and desktop) and choose **Latest turn** or an earlier one. It shows the files that turn edited, committed, or resolved conflicts in, and leaves out unrelated files brought in by `git pull`/`merge`/`rebase`. To see the whole branch, look at what the agent [pushed](./vm-threads.md#git-and-pushes).

- **Find in diff**: Click into a diff and press `mod+f` to search across all loaded files (automatically unfolds matching files; `Enter` / `Shift+Enter` navigates matches).

## Workspace files

Open files from agent file links, the file picker, or the Diff pane to read them.

On web and desktop, a file link in the chat opens in a dialog, so the right panel keeps what it was showing. **Open in panel** moves the file beside the conversation, and folder links always open there. To open files in the panel every time, change **Settings → Chat → Open file links in**.

- Supports syntax-highlighted code/JSON, rendered and raw views for Markdown, CSV, and TSV, and previews of PDFs, images, video, and audio. See [Browse and search a VM's files](./vm-threads.md#browse-and-search-a-vms-files) for the limits.
- Files are read-only. To change one, ask the agent.

## Inline review comments

Select lines in any diff or workspace file to leave a review comment. Comments attach to your composer as inline context chips so you can collect feedback across multiple files and send it to the agent in one message.

## Diff settings

Configure defaults in **Settings → Diffs & pull requests**:

- **Diff layout**: Unified (stacked) or split (side-by-side).
- **Diff colors**: Standard or colorblind-friendly palettes.
- **Hide whitespace changes**: Ignore whitespace-only edits.
- **Default diff file state**: Expanded or collapsed by default.
- **Open subagents, pull requests, and changes panels proactively**: Automatically open relevant panels when turns finish.
- **Open pull requests in T3 Code**: Open PR links inside T3 Code instead of an external browser (`Cmd/Ctrl+Click` always opens in your external browser).
