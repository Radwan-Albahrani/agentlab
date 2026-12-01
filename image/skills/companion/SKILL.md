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

## Guiding the setup: the person never needs the hub

You run the whole setup from this chat. The person only does what an app can't do without a human (click Create in
Slack, talk to @BotFather) and pastes values back; you store, check and start everything.

- **Ask with your question tool** (AskUserQuestion, or request_user_input in Codex), one value per question, at the step
  that needs it: it reaches the person as a question in T3 and as a phone push, and they answer from anywhere. Give
  choices as options (the app, optional features); for a token, one free-text question saying exactly where to copy it
  from and what it starts with. Never ask for several secrets at once.
- **Check every value before storing it**, with a direct API call from here (they're the person's own tokens, so
  calling the app's API with them is fine), and say what you found, never the value:
  - Slack bot token: `curl -s -H "Authorization: Bearer $T" https://slack.com/api/auth.test`: `"ok":true`, and
    tell them the workspace and bot name it shows.
  - Slack app-level token: `curl -s -X POST -H "Authorization: Bearer $T" https://slack.com/api/apps.connections.open`:
    `"ok":true`.
  - Slack member ID: `curl -s -H "Authorization: Bearer $BOT" "https://slack.com/api/users.info?user=$ID"`: ask them to
    confirm the name it shows is theirs.
  - Telegram token: `curl -s "https://api.telegram.org/bot$T/getMe"`: `"ok":true`; tell them the bot's @username.
  Put the token in a shell variable inside the one command that checks and stores it, and `unset` it after (as in the
  steps below); never echo it, write it to a file or commit it.
- **A wrong value is caught here, not by a companion that won't start.** If a check fails, say what it means (wrong
  token type, app not installed yet, revoked) and ask again.
- **Finish with a real message**: when it's up, ask them to message it, then read `companion logs <name>` until you see
  it arrive, and confirm it in this chat. Only then is the setup done.
- What they paste lands in this chat's history (in this agent's T3, which only they and admins can open). Say so once
  when you ask for the first token; if they'd rather not, they can type the secret into their hub (their agent's page →
  the companion → secrets) and tell you when it's done, and you carry on from the checks.

## Which app

Ask the person where they want it, if they haven't said (a question with two options): **Slack** (a workspace's
channels and DMs; can also act for them with their own user token: errands, team mode) or **Telegram** (a bot in
their private chat with it, each task a topic, plus any groups they add it to; no errands or team mode). The app is
fixed at creation; to switch, create a new companion.

## Setting up a new Slack companion, end to end

Steps 2-4 need the person because Slack has no way to create an app without a human; tell them what each click is for.

1. **Create it.** Ask for a short name (lowercase, e.g. `helper`) and the name people will tag in Slack:
   `companion create helper --display-name "Helper"`.
   It prints the checkout path and a long `https://api.slack.com/apps?new_app=1&manifest_yaml=...` link. If the host
   refuses (for example the name is taken elsewhere on the cluster), tell the person what it said and pick another.
2. **The Slack app.** The link already holds the whole app (name, scopes, events, Socket Mode), so creating it is three
   clicks. Give it as a Markdown link, `[Create the Slack app](<link>)`, and tell them what they'll see: pick the
   workspace → Next → a summary of what the bot can read and do → Create. Some chat views break a link this long: if
   it doesn't open Slack's form filled in, run `companion manifest helper --display-name "Helper"` and give them its
   YAML in a code block with the steps it prints (api.slack.com/apps → Create New App → From a manifest → the
   workspace → YAML → paste → Next → Create). Ask them to say when it's created (a yes/no question).
3. **Install it.** In the new app's settings: "Install App" → "Install to <workspace>" → Allow. Then ask for the
   **Bot User OAuth Token** (starts with `xoxb-`) from "OAuth & Permissions". Check it with `auth.test`, then store it:
   ```
   T='xoxb-...'; curl -s -H "Authorization: Bearer $T" https://slack.com/api/auth.test | grep -q '"ok":true' \
     && printf '%s' "$T" | companion secret helper bot-token.txt; unset T
   ```
   (`companion secret` reads the value from stdin; `printf` is a shell builtin, so it never shows in the process list.)
4. **App-level token.** "Basic Information" → "App-Level Tokens" → "Generate Token and Scopes", any name, add the
   scope `connections:write`, Generate, and ask for the token (starts with `xapp-`). Check it with
   `apps.connections.open`, store it as `app-token.txt`.
5. **The owner.** Ask for their Slack member ID (their profile → ⋯ → "Copy member ID", it looks like `U01ABCDEF`).
   Look it up with `users.info` and the bot token and ask them to confirm the name, then store it as `owner.txt`.
6. **Optional features**, one question with the choices (multi-select), and only the ones they pick:
   `user-token.txt` (their own read-only user token `xoxp-`, "OAuth & Permissions" → User OAuth Token, so it sees their
   DMs and threads; check with `auth.test`), `github-app-id.txt` and `github-app-key.pem` (a GitHub App, for pull
   request reviews), `work-tools.md` (notes about their tools, which you can write with them). Settings:
   `companion settings helper '{"key": "value"}'` (or `@file.json`); the README lists them, so offer the ones that
   matter as choices rather than asking them to read it.
7. **Start it**: `companion restart helper`, then `companion status helper` and `companion logs helper`. When it's up,
   ask the person to DM it or tag it in a channel it was invited to (`/invite @Helper`), and watch the log for it.

## Setting up a new Telegram companion, end to end

Telegram bots are made by talking to @BotFather, so step 2 is the person's, in their Telegram app.

1. **Create it.** Ask for a short name (e.g. `helper`) and a display name:
   `companion create helper --display-name "Helper" --app telegram`. It prints the checkout path and these steps.
2. **The bot.** Give them the exact messages to send, so they only copy and paste:
   - open [@BotFather](https://t.me/BotFather) and send `/newbot`
   - when it asks for a name, send the display name (e.g. `Helper`)
   - when it asks for a username, send one ending in `bot`; suggest a free-looking one (e.g. `<their-name>_helper_bot`)
     and have a second ready, since taken names are refused
   - BotFather answers with the **bot token** (it looks like `123456789:ABC-...`): ask for it (one free-text question).
   Check it with `getMe`, tell them the @username, and store it as `bot-token.txt`. Then **topics**, so each task gets
   a topic of its own: in BotFather, `/mybots` → the bot → Bot Settings → topics (threaded mode) for private chats →
   turn on. Check it took: `getMe` answers `"has_topics_enabled":true`; if not, walk them through it again.
   You set the rest yourself with the token, so they don't have to in BotFather: a description people see before
   pressing Start (`setMyDescription`) and a one-line about (`setMyShortDescription`), saying whose companion it is
   and what to send it; show them the wording first.
3. **Their user id, without asking for it.** The companion isn't running yet, so you can read the bot's updates
   yourself: ask them to open `https://t.me/<username>` and press Start, then
   `curl -s "https://api.telegram.org/bot$T/getUpdates"` shows their message with `from.id` and their name. Confirm
   the name with them and store that id as `owner.txt`. (If several people messaged it, ask which one is them.) Don't
   call `getUpdates` again once the companion runs: only one reader can poll a bot.
4. **Optional features**: the GitHub App for pull request reviews and `work-tools.md`, as for Slack.
5. **Start it**: `companion restart helper`, then `companion status helper` and `companion logs helper`. Ask them to
   send it a message (their earlier /start was read by you, not by it), watch the log for it, and to add it to any
   group it should post in. Group privacy mode can stay on: it sees messages that mention it or reply to it.

Telegram has no `app-token.txt` or `user-token.txt` (`companion secret` refuses them), so no errands or team mode; the
`mode` setting's team and dry-run choices do nothing there.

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
