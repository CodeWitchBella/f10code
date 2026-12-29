# Guest links

Share one thread with someone in their browser, without an account. They follow the conversation live, and any message they send waits until you send it to the agent or dismiss it.

## Before you start

- Turn on **Settings → Labs → Guest links** on the computer the thread runs on. Turning it off pauses every guest.
- Set up [end-to-end encrypted access](./remote-access-encrypted.md) on that computer. Guests connect to it directly, so it must stay on.
- Reach the computer over that encrypted access yourself, or use the desktop app on it. From a device that is connected to it directly, making a link fails and says so.

## Share a thread

1. Open the thread's menu or the command palette and choose **Share with guest**.
2. Create the link, copy it and send it. It is shown only once.
3. The guest opens it, chooses **Join** and enters a name.

The Android app does all of this too. There, press and hold the thread in the list and open **More**, or open the menu at the top of the thread. Guests always join from a browser: the app doesn't open guest links.

One link works for 24 hours, in up to 8 browsers, for example on the guest's laptop and phone. A thread has one guest at a time, and a new link ends the current one. A computer can have 16 guest links at once.

A guest's message appears at the end of the thread, and the sidebar shows **Request**. **Send** runs it like a message of yours, with the thread's permission mode, so read the text and files first. Up to 3 messages can wait at a time; the guest can send more once you answer.

## End access

The sidebar marks shared threads: a chain while the link is open, a person while a guest is in. The **Settled** header has the same mark when a thread inside is shared. The thread's menu, the header (on Android, the line above the message box) and the command palette have:

- **Revoke guest link**: nobody else can join. A guest who is already in stays.
- **Remove guest**: ends access at once in every browser they joined from, and closes the link. Messages that still wait are deleted.

**Settings → Sharing & access → Guests** lists the guests and open links of all threads. On Android, that list is under **Settings → Environments**: choose the environment, then **Devices**.

Archiving or deleting a thread removes its guest, ends the link and deletes messages that still wait. F10 Code always asks first. Unarchiving the thread, or **Undo**, doesn't bring the guest back.

After 24 hours the guest is out, but messages you haven't answered stay. Send or dismiss them, or clear the ended link to delete them.

## What guests see

Everything in the thread: messages, files, images, reasoning, plans, questions and command output. Paths and anything else that a command printed show too, so share only threads you'd show in full.

They can't see diffs, the project's files or the agent's HTML visuals, change settings, or answer the agent's questions and approvals. Images in a reply that are files in a VM don't show. Videos and audio can only be downloaded.

They can attach up to 4 files to a message, 10 MB in total.

## Good to know

- Anyone who has the link can join while it is open. Send it privately, and revoke it once your guest is in.
- A browser keeps the opened link in its history, which may sync to other devices. On a shared computer, open it in a private window.
- The connection is end-to-end encrypted, but whoever hosts the web app that the link opens could read what the guest reads.
- The guest's browser and your computer learn each other's network addresses.
- There is no relay, so guests on some networks can't connect.
