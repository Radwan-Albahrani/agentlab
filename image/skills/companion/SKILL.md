---
name: companion
description: Create, set up, change, test, restart, debug and remove your companion bots (Slack or Telegram bots that run next to you; their code lives in /workspace/companions). Use whenever the person mentions a companion, their Slack or Telegram bot or "the bot", asks to set up a companion, a Slack bot or a Telegram bot, to add, change or remove a feature or behaviour of the bot, change its persona, fix it, read its logs or restart it.
---

# Your companion bots

A companion is your partner in a chat app, Slack or Telegram (its *app*): a bot that runs in its own container next
to you, on behalf of the person you both work for. It's your front-end there. People talk to it, it hands real work to
you (it starts and follows chats in your T3 through the companion bridge), and it brings your answers back to the
chat. You create it, its code is a git repo in your workspace, and you control it with the `companion` command. You
have no network path to the host or to the companion's container; the command works through request files the host
answers.

## Find out what you have

Never assume names:

```
companion list                 # your companions and how each is doing
companion status <name>        # heartbeat, version, last error
```

## Where things are

| What | Where |
|---|---|
| its code (a git repo) | `/workspace/companions/<name>/` |
| how to change it | `/workspace/companions/<name>/README.md`, section "Changing your companion" (read it first) |
| its log | `/workspace/.companion/<name>/logs/companion.log` (`companion logs <name>`, `-f` to follow) |
| its status | `/workspace/.companion/<name>/status.json` (`companion status <name>`) |
| template updates | the `template` branch (merged in for you; see below) |

## Which app

Ask the person where they want it, if they haven't said: **Slack** (a workspace's channels and DMs; can also act for
them with their own user token: errands, team mode) or **Telegram** (a bot in their private chat with it, each task a
topic, plus any groups they add it to; no errands or team mode). The app is fixed at creation; to switch, create a new
companion.

## Setting up a new Slack companion, end to end

Do these in order and tell the person what you're doing; steps 2-4 need them because Slack has no way to create an
app without a human.

1. **Create it.** Pick a short name with the person (lowercase, e.g. `helper`) and the name people will tag in Slack:
   `companion create helper --display-name "Helper"`.
   It prints the checkout path and a long `https://api.slack.com/apps?new_app=1&manifest_yaml=...` link. If the host
   refuses (for example the name is taken elsewhere on the cluster), tell the person what it said and pick another.
2. **The Slack app.** Give the person the link. They open it, pick their Slack workspace, check the summary and click
   Create. (The link already contains the right scopes, events and Socket Mode.)
3. **Install it.** In the new app's settings: "Install App" → "Install to <workspace>" → Allow. Then ask them to copy
   the **Bot User OAuth Token** (starts with `xoxb-`) from "OAuth & Permissions".
4. **App-level token.** "Basic Information" → "App-Level Tokens" → "Generate Token and Scopes", any name, add the
   scope `connections:write`, Generate, and copy the token (starts with `xapp-`).
5. **Store the tokens** as they paste them to you, one at a time. `companion secret` reads the value from stdin
   (`printf` is a shell builtin, so it never shows in the process list), and it's never shown again:
   ```
   printf '%s' 'xoxb-...' | companion secret helper bot-token.txt
   printf '%s' 'xapp-...' | companion secret helper app-token.txt
   ```
   Don't repeat the tokens back, write them to files, or commit them.
6. **The owner.** Ask the person for their Slack member ID (their profile → ⋯ → "Copy member ID", it looks like
   `U01ABCDEF`) and store it: `printf '%s' 'U01ABCDEF' | companion secret helper owner.txt`.
7. **Start it**: `companion restart helper`, then `companion status helper` and `companion logs helper`. When it's up,
   ask the person to DM it or tag it in a channel it was invited to (`/invite @Helper`).

Optional secrets, only when the person wants the feature: `user-token.txt` (the person's own read-only user token
`xoxp-`, from "OAuth & Permissions" → User OAuth Token, so it can see their DMs and threads), `github-app-id.txt` and
`github-app-key.pem` (a GitHub App, for pull request reviews), `work-tools.md` (notes about their tools). Settings:
`companion settings helper '{"key": "value"}'` (or `@file.json`); the README lists them.

## Setting up a new Telegram companion, end to end

Telegram bots are made by talking to @BotFather, so steps 2-4 are the person's, in their Telegram app.

1. **Create it.** Pick a short name with the person (e.g. `helper`) and a display name:
   `companion create helper --display-name "Helper" --app telegram`. It prints the checkout path and these steps.
2. **The bot.** They open @BotFather, send `/newbot`, give it a name (the display name) and a username that ends in
   `bot`. BotFather answers with the **bot token** (it looks like `123456789:ABC-...`); ask them to paste it to you.
3. **Topics.** In @BotFather: `/mybots` → the bot → Bot Settings → turn on topics (threaded mode) for private chats.
   The companion opens a topic per task in the person's chat with it; without topics, everything lands in one chat.
4. **Their user id.** Their numeric Telegram user id (not the @username): they can get it from @userinfobot. It looks
   like `123456789`.
5. **Store them**, one at a time, never repeated back, written to files or committed:
   ```
   printf '%s' '123456789:ABC-...' | companion secret helper bot-token.txt
   printf '%s' '123456789' | companion secret helper owner.txt
   ```
6. **Start it**: `companion restart helper`, then `companion status helper` and `companion logs helper`. When it's up,
   ask the person to open the bot and send it `/start` (a bot can't message anyone first), and to add it to any group
   it should post in. Group privacy mode can stay on: it sees messages that mention it or reply to it.

Telegram has no `app-token.txt` or `user-token.txt` (`companion secret` refuses them), so no errands or team mode; the
`mode` setting's team and dry-run choices do nothing there. Optional secrets are the same as Slack's GitHub App and
`work-tools.md`.

## Changing it

1. Read the checkout's README ("Changing your companion") and the code you are about to touch.
2. Make the change. Keep it small; add or update tests in `tests/`.
3. `companion test <name>`: runs its tests here, in a venv of its own. Fix until they pass.
4. Commit: `git -C /workspace/companions/<name> commit -am "<what and why>"` (one commit per change, so it can be
   reviewed and rolled back).
5. `companion restart <name>`: the host restarts it with your code (a restart also installs changed requirements).
6. Check it came up: `companion status <name>` and `companion logs <name>`. A companion whose code fails to start
   stays down until it's fixed.
7. If it broke: `git revert HEAD`, `companion test <name>`, `companion restart <name>`, then find out what went wrong.

`companion stop <name>` / `companion start <name>` stop and start it without changing anything.

**Template updates arrive on their own.** When agentlab improves the companion template (fixes, security updates),
the host commits it to the checkout's `template` branch and merges that into your branch as a commit named
`chore: merge agentlab template <from>..<to>`, then restarts the companion and checks it comes up (if it doesn't, that
merge is undone). It only does this when your checkout has no uncommitted changes and the merge has no conflicts, so
your work is never touched; commit your changes to get updates. When the hub or `agentctl status` says the template
update **needs merging** (conflicts), the host starts a chat asking you to merge it: `git merge template`, resolve
each conflict keeping your behaviour and the template's fixes (where both fix the same thing, take the template's
version, so later updates merge cleanly), `companion test <name>`, commit, `companion restart <name>`, check status
and logs.

Conflicts come from editing the template's own code. Keep your customisations in as few places as you can, and when
you fix a bug in the template itself (not something you customised), tell the person: it belongs in agentlab, so
every companion gets it and the next update doesn't collide with your copy.

## Settings and secrets

You can set them (`companion settings`, `companion secret`) but never read secrets back; the person can also edit both
in their hub (their agent's page → the companion). If a change needs a new setting or secret, add code that reads it
with a clear error when it's missing, then set it or tell the person what to set.

## Removing it

`companion remove <name>` stops it and removes it from the cluster (its data is kept aside by the host). Its code
stays in `/workspace/companions/<name>`; delete that folder only if the person asks. Also tell them to delete the
Slack app (api.slack.com → the app → "Delete App") or the Telegram bot (@BotFather → `/deletebot`) if they won't use
it again.
