---
name: upstream-differences
description: Find where F10 Code behaves differently from upstream T3 Code and report the differences that end-to-end encryption and VM isolation don't force. Use when asked what the fork lost, changed or added compared with upstream, or for a parity audit; use rebase to take upstream's changes.
---

# Differences from upstream

Explorers find differences in behaviour, fresh reviewers judge each one, and the user gets those that aren't **inherent**. A difference is inherent when upstream's behaviour can't exist here without weakening end-to-end encrypted remote access or Firecracker VM isolation. "Possible, but not built yet" isn't inherent.

The run only reads and reports. Fixes, and new entries in `vm-fork/hidden.md`, wait for the user's decisions in step 5.

**Defaults the user can change** (say in the report which ones you used):

- _Inherent_ is strict, as above. Loose also drops whatever E2E or VMs caused, even if it could be built.
- Differences already documented as deliberate are judged too, but reported in a separate list, one line each.
- Features only F10 Code has count as differences.

## 1. Pin both sides

```sh
git fetch upstream main --tags
FORK=$(git rev-parse main)
BASE=$(git merge-base "$FORK" upstream/main)
git tag --points-at "$BASE"
git diff --shortstat "$BASE" "$FORK"
git diff --dirstat=files,2,cumulative "$BASE" "$FORK"
git diff --name-only --diff-filter=D "$BASE" "$FORK" | cut -d/ -f1-4 | sort | uniq -c | sort -rn | head -40
```

Compare with the merge base, not upstream's newest release: what upstream did since is the `rebase` skill's work, not a difference the fork made.

Make a folder for the run outside the checkout, where the user keeps lasting records, with `findings/` and `verdicts/` in it. Look there for an earlier run's report too. Keep it from the explorers, whose read should be fresh, and use it in step 4.

Done when you have both commits, the folder, and the fork's diff by area.

## 2. Explore

Start one read-only subagent per area, in parallel. Brief each with pointers: `explorer.md` in this folder, both commits, its area's paths, and its file, `findings/<area>.md`. The areas that fit v0.1.18; adjust them to step 1's numbers, so that each is one agent's work and every changed path that ships has an owner. Put the whole table in each brief, so that an explorer knows what belongs to another:

| Area                         | Covers                                                                       |
| ---------------------------- | ---------------------------------------------------------------------------- |
| Web chat                     | Chat view, composer, timeline, panels, files, diffs, browser                 |
| Web shell and settings       | Sidebar, settings, command palette, keybindings, onboarding, routes          |
| Orchestration, providers     | `orchestration-v2`, `provider`, text generation, MCP tools                   |
| Rest of the server           | Git, files, terminals, previews, scheduling, usage, CLI                      |
| Remote access                | Pairing, scopes, connections, SSH, guest links, and what replaced T3 Connect |
| Mobile (`apps/mobile`)       | The React Native app                                                         |
| Mobile (`apps/mobile-nitro`) | The Nitro app                                                                |
| Desktop and distribution     | Electron shell, updates, packages and platforms, hosted web app              |

`packages/contracts`, `packages/shared` and `packages/client-runtime` belong to the area whose behaviour they change: tell each explorer to follow them.

Then start one more explorer for the gaps, `findings/gap.md`, beside step 3's reviewers. It gets the findings files and two jobs:

- **Dead controls.** Compare what the server refuses or ignores for VM threads and encrypted connections with what each client still offers: menus, settings, slash commands, `@` mentions, shortcuts, drag and drop, docs. The area explorers read the diff, and a dead control is usually code that didn't change. On v0.1.18 this explorer alone found six of the 14 entries that looked accidental.
- **Unread code**: what the "Not covered" sections name and a user could notice.

Done when every area and the gaps have a findings file, and what is still not covered is noted for the report.

## 3. Review

Start fresh subagents that wrote none of the findings they judge. Brief each with pointers: `reviewer.md` in this folder, both commits, the findings files it judges, the definition of inherent in force, and its `verdicts/<area>.md`. Areas that overlap share a reviewer, so that one cause gets one verdict: both mobile apps, and remote access with distribution. The gap findings get a reviewer once they are written.

Done when `node .agents/skills/upstream-differences/tally.mjs <run folder>` reports no problem. Until there is a `REPORT.md` it also prints each finding to report beside its verdict, which is step 4's input; send it to a file, since it is long.

## 4. Report

Merge findings with one cause, across areas: many show up in several. Take the verdict's corrections over the finding's text. Read the code yourself for everything you are about to call accidental, and say which of those you didn't check.

Write `REPORT.md` in the run folder, each section ordered by how much a user would notice, and every entry ending with its IDs:

1. **Looks accidental**: regressions and dead controls. What happens, on which clients, and the fix.
2. **Lost or restricted, and not recorded as a decision**, with what parity would take.
3. **Changed, and not recorded as a decision.**
4. **Already decided or documented, and not inherent**: one line each, with the document that says so.
5. **Added by F10 Code.**
6. **Judgement calls**: where a different reading of inherent would move findings in or out, with their IDs.
7. **Not covered**, and that nothing was run, if so.

Start it with both commits, the defaults in force and the counts from `tally.mjs`. If there was an earlier run, mark what is new since then, and keep what the user decided on it. Mention documents that turned out to be wrong, `vm-fork/hidden.md` included.

Done when `tally.mjs` still reports no problem, now that it also checks the report for every ID, and the run folder is saved the way the user keeps such records.

Reply with sections 1 and 6, the top of section 2 and a link to the report. Then offer to go through the findings as questions.

## 5. Ask how to resolve them

When the user wants the questions, ask about every entry of sections 1 to 3, a few at a time, in the report's order. Settle first, without a question, what the user decided before, and say so.

- **Mark parity.** End the label of every option that gives the user upstream's behaviour with `(parity)`, whether or not it is also the recommended one: `Restore it (Recommended) (parity)`. An option that gets only part of the way, such as hiding a dead control or adding a note, goes unmarked. When no option is parity, say in the question why it isn't offered.
- **Explain the feature first** when the user may not know it: what it does upstream, for whom, and what F10 Code does instead. Show that before the question opens, since the question may hide it.
- An answer that asks for more, or doubts the premise, reopens the question: look into it, then ask again with better options.

Done when every entry has the user's decision, recorded beside the report: fix, build later (`vm-fork/roadmap.md`), or deliberate (`vm-fork/hidden.md`).
