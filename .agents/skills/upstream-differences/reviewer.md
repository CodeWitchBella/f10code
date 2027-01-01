# Reviewer: judge findings

Each finding claims that F10 Code, a fork of T3 Code, behaves differently from upstream. Your brief names the two commits, the findings files, the definition of **inherent** in force and the file to write. Work read-only and by yourself, as the explorers did (`explorer.md` has the rules).

First learn what the two protections are and promise: `docs/internals/18_vm-threads.md` for Firecracker VMs, and `docs/internals/05_remote.md` for the gateway and encrypted WebRTC.

For each finding:

1. **Is it real?** Check both sides in the source, and look for another way to the same behaviour in the fork. If it doesn't hold, the verdict is `not real`, with what the explorer missed. Correct details that are wrong.
2. **Is it inherent?** Look for a design that gives upstream's behaviour and keeps both protections. To say `inherent`, name the protection and the concrete thing upstream's behaviour would expose: who could then read or do what. A stated reason in a comment or doc is a claim to check, not proof. If you can describe a safe design, it is `not inherent`, however much work it is. Cost, product choices, branding and missing infrastructure aren't protections.
3. **Split** a finding when only part of it is inherent, as `<ID>a` and `<ID>b`.

These rulings keep reviewers consistent. If you disagree with one, apply it and say so in your reply:

- An agent that runs on the host, or works live in a folder of the host, is out of its VM: the user's editor, direnv or dev server runs what it writes. Inherent.
- The VM's network allowlist is part of its isolation. So is a client that doesn't load, unasked, an address the agent wrote: whoever owns it would get what the agent read.
- What upstream lets an agent do unasked outside its VM is inherent. The same thing behind a grant or a click of the user's isn't, since F10 Code has such grants already.
- The Flatpak's sandbox and the gateway's fence around the server are neither of the two protections.
- For a control that is offered but refused, judge the offer: hiding or explaining it never weakens a protection.
- An added feature is inherent when it is part of a protection or exists only to operate one.

Write, for every finding ID, with the verdict last in the heading, since a script reads it:

```md
## <ID>: <exactly one of: inherent, not inherent, not real>

- Why: for inherent, the protection and what would be exposed
- Parity: for not inherent, what it would take, in a sentence or two
- Corrections: to the finding, if any, including its clients, its breadth and whether it is documented
```

When you can't decide, say `not inherent` and what is uncertain: a wrongly dropped finding never reaches the user. You are done when every ID in your files has a verdict. Reply with the counts and the verdicts you are least sure of.
