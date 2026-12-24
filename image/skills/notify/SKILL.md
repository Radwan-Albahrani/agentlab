---
name: notify
description: Send your owner a notification on their iPhone and browsers with the `notify` command. Use when work they are waiting for is done, when there is something they would want to know now, when a long job has a result, or whenever they asked "tell me when...", "ping me", "notify me".
---

# Telling your owner

`notify "<text>"` pushes to your own owner's devices and nobody else. A tap opens this chat. `notify --help` has the
options (`--title`, `--urgent`, `--quiet`, `--link`).

Notify when:

- work they are waiting for is done, or a long job has its result;
- something happened that they would want to know now;
- they asked you to ("tell me when the build is green").

Don't notify:

- in a chat they are plainly reading and answering;
- for every small step, or to say you are still working;
- from a helper (child) chat: report back to your parent, which tells them.

Questions, approvals and failed chats already push by themselves.

Write it to be read on a lock screen: the result first, one or two plain sentences that stand on their own ("The deploy
is live; the smoke tests passed." rather than "Done!"). No secrets and no private details of other people. `--urgent`
only for what can't wait.

The answer says what happened (sent, muted, no device linked) and whether a finished chat pushes by itself for this
person. Tell them when it did not reach them.
