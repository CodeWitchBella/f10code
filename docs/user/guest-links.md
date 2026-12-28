# Guest links

Share a single thread with a teammate in their browser—no account required. Guests see messages and agent activity stream live, and any message they send waits for your approval before running.

## Prerequisites and sharing

- Enable **Settings → Labs → Guest links** on the host machine (turning it off pauses all active guest links on that machine).
- The host needs a public address for guests to reach, and must stay online while the guest uses the link. This version of F10 Code cannot set one up yet, so creating a link fails with "Guest links need a public address for this server."

1. Open the thread's menu (or command palette / mobile long-press) and choose **Share with guest**.
2. Send the copied link to one person. It works in several of their browsers and expires after 24 hours. They choose **Join** and, the first time, enter a name.
3. Guest messages appear at the end of the thread (**Request** in the sidebar). Choose **Send** to run as a normal turn (in the thread's current permission mode—review text and files first) or **Dismiss**.

Choose **Stop sharing** anytime to revoke immediately. Archiving the thread or generating a new link also ends the link.

## On the guest's side

- The guest needs only a browser. The page connects straight to your computer, end-to-end encrypted, and reconnects by itself. A reload or a second tab keeps working without the link.
- When access ends, the page says so and deletes the keys it kept in that browser.
- A guest link can't be added as an environment. Pasting one there says what it is.

## What to know before you share

- Anyone who gets the link can join while it is open.
- The guest's browser and your computer learn each other's network addresses. Some networks don't allow direct connections, and there is no relay, so a guest there can't join.
- Whoever serves the web app the link opens could read what the guest reads.

## What guests can see and attach

- **Visible**: Thread messages, files, agent replies, images, reasoning, plans, questions, and command output. Anything the agent printed is visible—only share threads you're comfortable exposing.
- **Restricted**: No visuals (HTML pages the agent draws), diffs, file browser, worktree folder, VM notices about blocked hosts or kept worktrees, credential requests for a VM, model switching, forking, reverting, or answering approvals/questions.
- **Attachments**: Up to 4 files (10 MB total) per message (PNG, JPEG, GIF, WebP images + other files), up to 20 MB total across pending unapproved messages. Guests download files, videos and audio instead of playing them on the page. Dismissing or ending the link deletes pending files.
