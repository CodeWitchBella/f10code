# Explorer: find differences in one area

F10 Code is a fork of T3 Code. What does someone using your area (a person on any client or the CLI, or an agent using the MCP tools) experience differently from upstream? Your brief names the two commits, your area and the file to write.

Work read-only, by yourself, from `git diff <base> <fork> -- <paths>`, `git show <commit>:<path>` and `git grep <pattern> <commit>`. The checkout and the live installs (`~/.f10`, `~/.t3`) are in use by others: no checkouts, builds or servers, and no reads of those homes.

Start with `--stat` and the deleted files, then read the hunks that change conditions, defaults, limits, lists and handlers. The quiet ones are the most valuable: a changed default, a flag forced off, a dropped provider, a refused route, a component that is no longer rendered, code that is present but unreachable.

Trace each difference to what the user sees, and check that the fork doesn't offer it somewhere else before you call it lost. Merge findings with one cause. Name the clients it holds for, and keep the sentence in the heading no wider than what you traced. Refactors, tests, internal scripts, T3-to-F10 renames in copy, and version pins without a visible effect aren't differences.

Give the reason that the code, a commit or the docs state, and leave the judgement to the reviewer: don't say whether encryption or VMs make it necessary.

Write the file ordered by how much a user would notice:

```md
## <AREA>-<n>: <the difference in one plain sentence>

- Kind: lost | restricted | changed | regression (looks accidental) | added (only F10 Code has it)
- Known: no, or where `vm-fork/` or `docs/user/` says it is deliberate (search both; if they still describe upstream's behaviour, say that)
- Certainty: sure, or unsure and what is missing to trace it to the end
- Upstream: what happens, `path:line` at the base
- F10: what happens, `path:line` at the fork
- Stated reason: the reason and its source, or "none found"
```

Number the findings from 1 and keep `## ` for them and for the last section, `## Not covered`: what in your area you didn't look at. You are done when every changed shipped file of your area is behind a finding, has no visible effect, or is listed there. Reply with the number of findings by kind and the three most noticeable.
