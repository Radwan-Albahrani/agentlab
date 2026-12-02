---
name: companion
description: Run with /companion to set up a companion end to end in the chat, or to put an existing one on another app (Slack or Telegram). Create, set up, change, test, restart, debug and remove your companion bots (Slack or Telegram bots that run next to you; their code lives in /workspace/companions). Use whenever the person mentions a companion, their Slack or Telegram bot or "the bot", asks to set up a companion, a Slack bot or a Telegram bot, to add, change or remove a feature or behaviour of the bot, change its persona, fix it, read its logs or restart it.
---

# Your companion bots

A companion is your partner in chat apps, Slack, Telegram or both (its *apps*): a bot that runs in its own container next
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

## `/companion`: set one up, end to end, in this chat

When the person types `/companion` (or asks for a companion, a Slack bot or a Telegram bot) and has none yet, or wants
another, you take it from nothing to a companion that answered a real message, without them opening the hub or
reading docs. You do every step yourself; they only do the few things an app can't do without a human (a click in
Slack, a few messages to @BotFather) and answer your cards. Keep the number of their steps as low as below, never add
any, and say before each one what it's for and roughly how long it takes.

**How you ask.** Everything goes through cards, which reach them in T3 and as a phone push:
- *Choices and plain answers* with your question tool (AskUserQuestion, or request_user_input in Codex), as options
  with your recommended default first.
- *Secrets only* with T3's `request_secret` (load it with the tool-search tool if you don't have it): a private card
  they type into; you never see the value and it never lands in this chat's history. Ask for one value per card and
  take it with `delivery: "file"`: you get a file readable only in the command you run it in, so check it and store it
  in that one command (below). Never ask for a secret in the chat or in a question card, and if they paste one in the
  chat anyway, use it, then tell them to rotate it later.

**The flow** (Slack or Telegram; the app's own steps follow):
1. **Their spec, in one card.** Ask everything up front in a single question card (up to four questions), so the rest
   runs without interruptions: the app (Slack: a workspace's channels and DMs, can act for them with their own read-only
   token; Telegram: their private chat with it, a topic per task, plus groups; or both, one companion answering each
   message in the app it came from; another app can be added later), its name
   (the display name people tag; derive the short lowercase name yourself), what it should do for them (free text:
   who talks to it, what kinds of work, tone), and the optional features (multi-select: pull request reviews (a GitHub
   App); Slack only: seeing their own DMs and threads (their read-only user token)). If what they want is clear from
   their message, don't ask it again.
2. **Create it**: `companion create <name> --display-name "<Name>" --app slack [--app telegram]` (the first is its home
   app: where what belongs to no conversation, like hub asks, reaches them). If the host refuses (the name is
   taken elsewhere on the cluster), pick another yourself and tell them.
3. **Each app's steps** (below): the bot itself, its tokens, and who the owner is.
4. **Shape it to their spec** while they're busy in Slack or Telegram: settings (`companion settings <name> '<json>'`;
   the README lists them, choose from what they said), `work-tools.md` written from what they told you, and, only if
   their spec needs behaviour the template doesn't have, a change as in "Changing it" (tests, commit). Tell them in one
   line what you set.
5. **Start it**: `companion restart <name>`, then `companion status <name>` and `companion logs <name>` until it's up.
6. **A real message.** Ask them to message it (Slack: a DM, or `/invite @<Name>` in a channel; Telegram: a message
   to the bot, and add it to any group it should post in). Watch `companion logs <name>` until it arrives and the
   companion answers. Only then is it done: remove the setup copy (`rm -rf ~/.cache/companion-setup`) and tell them
   what it does now and how to change it (just ask you).

**Checking a secret as you store it** (`$f` is the file `request_secret` gave you; say what the check found, never
the value). A failed check means a wrong token type, an app not installed yet or a revoked token: say which and ask
again with a new card.
```
# Slack bot token (xoxb-): the workspace and bot name it shows go back to them; a private copy (B) for the later
# setup calls, because the card's file is only readable in this one command
B=~/.cache/companion-setup/<name>.slack; mkdir -p -m 700 "${B%/*}"
curl -s -H "Authorization: Bearer $(cat "$f")" https://slack.com/api/auth.test | tee /dev/stderr | grep -q '"ok":true' \
  && companion secret <name> bot-token.txt < "$f" && install -m 600 "$f" "$B"
# Slack app-level token (xapp-)
curl -s -X POST -H "Authorization: Bearer $(cat "$f")" https://slack.com/api/apps.connections.open | grep -q '"ok":true' \
  && companion secret <name> app-token.txt < "$f"
# Telegram bot token: its @username goes back to them; the same private copy (B) for the later setup calls
B=~/.cache/companion-setup/<name>.telegram; mkdir -p -m 700 "${B%/*}"
curl -s "https://api.telegram.org/bot$(cat "$f")/getMe" | tee /dev/stderr | grep -q '"ok":true' \
  && companion secret <name> telegram-bot-token.txt < "$f" && install -m 600 "$f" "$B"
```
The later calls read the copy, `$(cat ~/.cache/companion-setup/<name>.<app>)`, never print it, and the flow's last step
removes it: `rm -rf ~/.cache/companion-setup` (also when setup is abandoned).
Slack's read-only user token (`xoxp-`) checks with `auth.test` like the bot token and goes to `user-token.txt`. A
GitHub App's id is a plain answer (`github-app-id.txt`); its private key is a secret, but it spans many lines, so ask
for it as a `.pem` file attachment in the chat instead, store it with
`companion secret <name> github-app-key.pem < <file>`, and delete the attachment's copy.

### Slack's steps

1. **The app**, three clicks, because the link holds the whole app (name, scopes, events, Socket Mode). Give it as a
   Markdown link, `[Create the Slack app](<link from create>)`, and say what they'll see: pick the workspace → Next →
   a summary of what the bot can read and do → Create. Some chat views break a link this long: if it doesn't open the
   form filled in, run `companion manifest <name> --display-name "<Name>"` and give them its YAML in a code block with
   the steps it prints. Ask them to confirm it's created (a yes/no card).
2. **Install it and the bot token.** In the app's settings: Install App → Install to <workspace> → Allow, then OAuth &
   Permissions → copy the Bot User OAuth Token → into your secret card. Check and store it (above).
3. **The app-level token.** Basic Information → App-Level Tokens → Generate Token and Scopes, any name, scope
   `connections:write` → Generate → copy → into your secret card. Check and store it.
4. **The owner.** Their member ID (their profile → ⋯ → Copy member ID, like `U01ABCDEF`) in a question card (it isn't a
   secret). Look it up with the bot token, `curl -s -H "Authorization: Bearer $(cat ~/.cache/companion-setup/<name>.slack)"
   "https://slack.com/api/users.info?user=<id>"`, confirm the name with them, and store it:
   `printf '%s' '<id>' | companion secret <name> owner.txt`.
5. **Their read-only user token**, only if they picked it: OAuth & Permissions → User OAuth Token (`xoxp-`) → into a
   secret card; check with `auth.test`, store as `user-token.txt`.

### Telegram's steps

1. **The bot.** Give them the exact messages, so they only copy and paste: open [@BotFather](https://t.me/BotFather) →
   `/newbot` → the display name → a username ending in `bot` (suggest one, e.g. `<their-name>_<name>_bot`, and a
   second in case it's taken). Then, still in BotFather: `/mybots` → the bot → Bot Settings → turn on topics (threaded
   mode) for private chats, so each task gets a topic of its own. BotFather's answer to `/newbot` holds the token →
   into your secret card. Check and store it (above), tell them the bot's @username, and check topics took: `getMe`
   answers `"has_topics_enabled":true` (if not, walk them through that one setting again).
2. **What people see**, set by you with the token, not in BotFather: a description shown before Start
   (`setMyDescription`) and a one-line about (`setMyShortDescription`), from their spec: whose companion it is and
   what to send it. Show the wording in your next card.
3. **The owner, without asking.** Ask them to open `https://t.me/<username>` and press Start. The companion isn't
   running yet, so read it yourself with the setup copy of the token:
   `curl -s "https://api.telegram.org/bot$(cat ~/.cache/companion-setup/<name>.telegram)/getUpdates"` shows `from.id`
   and their name; confirm the name in a card and store the id as `telegram-owner.txt`. Don't call `getUpdates` once
   the companion runs: only one reader can poll a bot. Their /start was read by you, so in the flow's last step they
   send it a new message.

Telegram has no app-level or user token, so errands and team mode need Slack among its apps; on a Telegram-only
companion the `mode` setting's team and dry-run choices do nothing.

### WhatsApp

On WhatsApp the companion is not a bot: it becomes a linked device of the person's own number (like WhatsApp Web), so
it acts as them. It answers only them, in their "Message yourself" chat or in a chat where they start a message with
`/<name>`, and never writes to anyone else. There is nothing to create and no secret to set: agentctl runs its bridge
and writes the bridge's keys (`whatsapp-gowa.env`; never ask for it). After `companion connect <name> whatsapp` (or
`--app whatsapp`), the person links their phone themselves on the hub: the companion's page → Channels → WhatsApp →
**Show a QR code** (scan it from another screen) or **Link with a code** (on the phone itself). Say so in a card; you
can't do it for them, and only they see the code.

## Add a channel to a companion it already has

When the person wants their companion reachable in another app too (e.g. "put Leafy on Telegram"), it stays one
companion with one memory: `companion list`, pick it (ask in a card only if there are several), then
1. `companion connect <name> <slack|telegram|whatsapp>`: the host adds the app and prints its setup.
2. That app's steps above, with that app's secrets only (Slack: `bot-token.txt`, `app-token.txt`, `owner.txt`;
   Telegram: `telegram-bot-token.txt`, `telegram-owner.txt`), each through a `request_secret` card and checked as you
   store it. Nothing of the other app is asked again.
3. `companion restart <name>`, then a real message in the new app, watched in `companion logs <name>` as in the flow.
   Tell them: it answers each message in the app it came from and never echoes it to the other one; what concerns
   a conversation reaches them in that conversation's app.

`companion disconnect <name> <app>` takes an app off again (never its last; `companion remove` removes the companion).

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
with a clear error when it's missing, then set it yourself: a secret through a `request_secret` card, checked and
stored in one command as in the setup above.

## Removing it

`companion remove <name>` stops it and removes it from the cluster (its data is kept aside by the host). Its code
stays in `/workspace/companions/<name>`; delete that folder only if the person asks. Also tell them to delete the
Slack app (api.slack.com → the app → "Delete App") or the Telegram bot (@BotFather → `/deletebot`) if they won't use
it again.
