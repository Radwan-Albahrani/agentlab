# Companion

A Slack bot that is one person's agent in Slack. It lives in that person's agent environment: every task it takes
becomes a T3 chat in their agent, and the chat's progress and answer come back to the Slack thread. Only the owner
gives it work; anyone else who addresses it gets one polite refusal.

What it does:

- **Tasks.** Tag it (`@Companion fix the flaky login test`) or DM it, and it starts a T3 chat with the whole thread
  as context. Reply in the thread to continue. It shows live progress, retries when the model is busy, and splits
  big work into T3 child threads. Replies and files (screenshots, documents) go into that thread. Settings →
  "People who can tag it" lets colleagues give it work too; their sensitive steps wait for your Approve.
- **Side answers.** A status question in a task's thread ("status?", "any update?", "what's going on") or anything
  starting with `btw` is answered on the side: the agent's quick model (Haiku, through the bridge's triage) reads a
  short digest of the chat (its latest steps, workers, PRs) and replies in two sentences at most. The chat is never
  messaged or interrupted.
- **Quick answers on the fast model.** Each new task is sized by the quick model while the thread is read: a quick
  ask starts its chat on T3's fast model (its text model, e.g. Haiku, at low effort); a bigger one, an unsure or slow
  verdict, and every PR review start on the agent's default model. A fast chat that finds the work bigger writes
  `{"type": "escalate"}` to its outbox: the same chat switches to the default model (`/api/t3/escalate`) and carries
  on, once, with its whole conversation. Settings → Advanced → "Quick answers on the fast model" turns it off.
- **Answered where it was asked.** Every message is answered in the thread it was written in: its side answer, the
  "queued" note, the thinking line and the turn's final message. Each turn records its `place` (`thread` or `case`);
  the one exception is a colleague's turn in a private case, whose final message is yours. The thinking line knows
  where it was posted and is edited there; when a newer message moves the turn, the line moves with it. An edit that
  adds the companion's tag to a message counts as a new message.
- **Where a chat starts.** Every new T3 chat is routed by `bot/projects.py`: only work projects (the codebases) are
  ever chosen, never a companion's own folder (`/workspace/companions/<name>`), so its own name in an ask leads
  nowhere. Each route says why (`named`, `channel`, `thread`, `topic`, `default`; `repo` or `checkout` for reviews),
  and the hub's Cases tab shows it under each case.
- **Cases.** Every conversation someone else has with it (a colleague's DM or tag, the requests channel, an errand,
  a review they asked for once they talk in it) is a case you follow from two threads in your DM. 📋 *the copy* is
  their conversation exactly as it is (who said what, files, edits), and nothing else; 🔒 *You ↔ the companion* is
  where it talks to you alone (its final word, cards, questions, warnings) and where you steer it. The agent talks to
  the two of you on purpose: they hear only the messages it chooses to send them, and its final message every turn is
  yours (a turn that sent them nothing says so). Your own messages in 🔒 (or in the T3 chat directly) are private;
  theirs wait while you talk to it. Something you write in the copy is moved to 🔒 and taken as written there.
  What you write in their thread is public and answered there. Everything
  waiting on you (approvals, posts, replies, logins) has its own card, and a card that is no longer waiting decides
  nothing. The hub's Cases tab shows each case with every message's state, and what waits on you on top.
- **Deciding from the hub.** Whatever waits on you is also in the hub's "Needs you" (`bot/decisions.py`), and a yes or
  no there runs the card's own button. On an approval, a reply, a post, an edit or a product-update draft, "Change
  it…" sends one line back instead: a draft is revised with it; an item's card says "Changed", the item is replaced
  ("Changed: <line>" in the case) and the agent's chat is told to redo it, so a new card and decision follow. A login
  or someone's ask takes no change, and a change to something no longer waiting changes nothing and says so.
- **Explicit states.** A task names who it is with (`party`), where you follow it (`case`), the turn under way
  (`turn`) and where it stands (`phase`), all in `bot/machine.py`. Every message in and out, and everything waiting
  on you, is an item in the task's ledger (`bot/ledger.py`) that moves only along its state machine (received →
  waiting for you → approved → sent, or refused, rejected, replaced, withdrawn, failed); a move it does not allow is a
  bug, not a state. The agent hands everything over through one file, `outbox/<task>/send.json`, where each item names
  its `type` and a message its `to`, with no defaults, and reads what became of each one in `receipts.json`.
- **Errands.** Tag it bare on someone else's message and it handles their request as you (find a document, give
  access, look something up). Anything sensitive (access, money, deleting, sharing) waits for your Approve; replies to
  them wait for your Send. Team mode also notices colleagues asking you directly; dry-run mode lets you rehearse.
- **A requests channel.** Pick one on the hub ("Requests channel") and invite the companion. Anyone on the team tags it
  with an ask there (untagged messages are left alone); it comes to your DM with Approve and Decline. Approved, it runs
  for them in its thread (a PR link is a review they follow) and their tagged replies there steer it (one that leaves what you approved, or wants sensitive
  information, comes back to you first); declined, they
  are told. The card is the ask's case: while it waits, your replies under it go to them; once taken on, you are
  talking to the agent about it (see Cases). Anything they add (tagged) while it waits joins the ask.
- **Posts, DMs and polls.** The agent never posts itself: it writes a file and the companion previews it for you,
  then posts it, DMs the people you named, or runs a poll (buttons, live count, closing on time, the winner).
- **Product-update drafts.** Drafts the agent prepares are previewed in your DM; reply to revise, tap to post, and a
  revision of a posted update edits the post in place.
- **Pull request review and QA.** From the hub's Pull requests tab or Slack (`@Companion <PR link>`, or "review"
  under a message linking a PR). A lead T3 chat reviews in lanes and runs the app to QA it, then the companion posts
  one review as its GitHub App: findings on their lines (one-click suggestions when small), a QA comment with
  screenshots, and on a re-review it edits its own comments and resolves the threads that were fixed. The agent only
  hands its review to the companion (`review.json`), never posts on GitHub itself; a chat that ends without handing
  one over (not stopped, asking or failed) is reminded once, and fails only if it ends that way again. Reviews asked
  for while others are still going form a batch with one Slack card (in your DM for the hub, in the asking thread for
  Slack), edited as each PR moves from queued to reviewing to its outcome; each finished PR is a reply in the card's
  thread, and the batch ends with one "All N reviews done" message. A review's questions come in that thread too:
  reply there (start with `#5922` when several reviews ask at once). "Reviews at a time" is a hub setting, and
  "GitHub people" pairs GitHub logins with Slack people, who get a DM with the result of a review of their PR.
  Colleagues can ask too ("Who can ask for reviews": everyone on the team by default): a DM or tag with a PR link
  joins your batch, with "for <name>" on the card (asking for one already going follows it). You get its questions;
  they get a status line in their thread that follows it (queued, reviewing, waiting on you, paused) and the result
  as a reply. One message can list several PR links: each is reviewed.

Everything it does is shown on the hub (task cards, events, polls, pull requests, settings).

## How it is wired

```
Slack (Socket Mode, outbound only) ──► companion ──► http://agent-<id>:8790/api/t3/*   (the agent's Accounts bridge)
                                           │  runs   /app    = the agent's checkout /workspace/companions/<name> (read-only)
                                           │  reads  /t3     = the agent's ~/.t3/userdata (progress, answers)
                                           │  writes /files  = the agent's /workspace/.companion (its own <name>/ folder:
                                           │                   attachments, outboxes, drafts, logs, status.json)
                                           └─ writes /data   = <data>/companions/<name>/ (what the hub reads, the venv)
```

`agentlab/companion` is only a base image: Python, this template's dependencies and a launcher (`base/run.py`). The
code that runs is the owner's agent's git checkout of this folder, so the agent can change its companion. On start
the launcher:

- stays down quietly (exit 0, status "not configured") while `agent-key.txt` or every chat app's required secrets
  are missing; an app whose own required secrets are missing waits for setup (status `waiting`) while the bot runs
  on the others (it narrows the bot's `COMPANION_APPS` and lists the rest in `COMPANION_NEEDS_SETUP`);
- installs a changed `requirements.txt` into `/data/venv` (on top of the image's packages); a failed install exits 1
  and the container's on-failure restart policy backs off;
- runs `python -m bot`, writing its output to `docker logs` and to `/files/<name>/logs/companion.log` (5 MB x 3), and
  keeps `/files/<name>/status.json` current: `state` (starting, installing, running, not configured, failed,
  stopped), `heartbeat`, `version` (the checkout's commit), `error` and `waiting`.

`tables.py` is the contract with the hub (database tables, heartbeat, settings, asks; `settings_rule.py` checks each
setting; `policy.py` decides where a notice to the owner goes, and the hub runs a copy of it) and `companion.py` the
bot's side of it. Any bot that writes that
folder shows up on the hub.

### Environment

| Variable | Default | |
|---|---|---|
| `COMPANION_NAME` | `Companion` | The name people tag; used in messages and in the agent's prompts. |
| `COMPANION_ID` | `NAME` lowercased | The companion's id on the hub. |
| `COMPANION_AGENT` | `agent` | The agent it lives in. |
| `COMPANION_BRIDGE` | `http://agent-<agent>:8790` | That agent's Accounts bridge. |
| `COMPANION_APPS` | `slack` | Its chat apps, comma-separated; the first is home until the owner picks one on the hub. |
| `COMPANION_NEEDS_SETUP` | empty | Set by the launcher for the bot: its other chat apps, still missing required secrets. |
| `COMPANION_SECRETS`, `COMPANION_DATA`, `COMPANION_FILES`, `COMPANION_T3` | `/secrets`, `/data`, `/files`, `/t3` | Mount points. |

### Secrets (`<data>/secrets/companions/<name>/`, mounted read-only at `/secrets`)

agentlab's `hub/secrets-map.json` is the one list of these files: which apps each belongs to, which the
companion can't start without, and what the hub, the watcher, agentctl and the agent's `companion` command say about it.

| File | |
|---|---|
| `owner.txt` | The owner's Slack user id (`U…`). |
| `bot-token.txt` | Bot token (`xoxb-…`). |
| `app-token.txt` | App-level token with `connections:write` (`xapp-…`), for Socket Mode. |
| `user-token.txt` | The owner's user token (`xoxp-…`), read-only scopes. Optional: without it, tags in the owner's own DMs and team mode don't work. |
| `telegram-owner.txt`, `telegram-bot-token.txt` | On Telegram: the owner's numeric user id and the bot's token from @BotFather. |
| `whatsapp-gowa.env` | On WhatsApp: written by agentctl, never by a person: `APP_BASIC_AUTH=companion:<random>` (its password with its own bridge) and `WHATSAPP_WEBHOOK_SECRET=<random>` (the key the bridge signs its webhook with). The bridge reads the same file as its `.env`. No owner file: the account linked is the owner's. |
| `agent-key.txt` | Shared key for the agent's bridge; the same value must be in the agent's `~/.config/agent/bridge-key`. |
| `github-app-id.txt`, `github-app-key.pem` | Optional, for pull request reviews. Read when used, so they can be added later without a restart. |
| `work-tools.md` | Optional. Prompt text describing the owner's work tools for errands (e.g. a read-only mail search CLI, a password vault CLI in the agent). Without it, errands use only the browser's logins. |

The container runs as uid 1000 (the agent's user, so the agent can read what it is handed): `/data`, `/files` and
`/t3` must be writable by 1000 (`/t3` only for SQLite's `-shm` file), and the secrets readable by it.

### Health

The poll loop rewrites `/data/heartbeat.json` every few seconds, so a container healthcheck can be:
`test $(( $(date +%s) - $(stat -c %Y /data/heartbeat.json) )) -lt 90`.

## Setting it up

Usually the agent does this itself: ask it for a companion and its `companion` skill walks you through the one part
only you can do, creating the Slack app. That part is a manifest link: open it, install the app to your workspace, and
hand over three things: the bot token, an app-level token with `connections:write`, and your Slack member id (plus
your user token if the companion should act as you). The agent saves them with `companion secret`; an admin can also
use `agentctl secret set companion/<name>/bot-token.txt` (and `app-token.txt`, `owner.txt`), or the dashboard's
Secrets screen. The key the companion and its agent share is made by `agentctl apply`, along with the companion's
code checkout. Then invite it to the channels it should post in (`/invite @Companion`).

The manifest is [`slack-manifest.yml`](slack-manifest.yml) if you'd rather create the app by hand (rename "Companion"
first).

### WhatsApp (the owner's own account)

On WhatsApp the companion is not a bot: it is a linked device of the owner's own number, through GOWA
(go-whatsapp-web-multidevice), a bridge agentctl runs beside it in the companion's stack, on a network only the two of
them share (no port, no route; the agent can't reach it). So it acts as the owner, and `bot/whatsapp.py` keeps one rule:

- only the owner's own messages can call it: in their "Message yourself" chat every message is a call; anywhere else a
  message that starts with the trigger (`/<companion id>`, or the word the owner sets on its Channels card), or one
  that quotes its message. Besides the owner, only people they gave access, in their 1:1 chat with the owner (never a
  group), with a message that starts with the trigger: it runs as their request, as a colleague's on Slack (the owner
  follows it in the self chat; what goes to them is the agent's choice, under the owner's routing rules). The owner
  gives access by sending `/leafy /allow` in that person's chat and takes it back with `/leafy /deny` (or `/remove`);
  it answers there (✅ on the command and one line, such as "Salah can now call me here") and logs it in the self
  chat, and in a group the commands do nothing. The hub's Settings → "Who can use it
  on WhatsApp" lists them, adds by number and removes. They are WhatsApp ids in the one `access` setting (settings.json,
  which both the hub and the bot write; ids name their app, `settings_rule.app_of`). Nobody else's message is read,
  answered or refused;
- it writes only in the self chat, or in a chat the owner called it in during the last 24 hours (each call renews it),
  or in a person's chat within 24 hours of their own call while they still have access. An answer for them that comes
  after that goes to the owner's self chat instead, saying why.
  It never starts a chat, never writes to anyone it was not called by, sends at most three messages per answer
  (longer: a file), paced, and every message starts with its name (`*Leafy:*`). Thinking lines, reactions and edits
  happen only in the self chat, but for a call anywhere else (the owner's or a person's): 👀 on it at once and one
  status message, edited only to say how long it has been working ("Thinking…", "Working on it…", "Still working…
  (5 min)", "Done."), never what, so nothing of the owner's side (approvals, pauses, their private talk with it)
  shows; edits stop after WhatsApp's ~15 minutes. The owner's own call gets the status message only when its answer
  takes over 5 seconds: a quick one gets 👀 and the answer alone.
  `_send` is the one caller of the bridge's send routes and asks `_may_send` first
  (`scripts/archcheck.py` checks it); a refused send says why, like any app's refusal;
- calls made while it was down (a restart, a deploy) are read from the bridge's store when it is back: the self chat,
  the chats called in the last 24 hours and the 1:1 chats of the people with access (never all chats), only what came
  after the last message it heard and within 24 hours, oldest first, each through the same checks as live (access at
  that time, 1:1, the trigger, not handled before); a person's 24 hours count from their call.

Linking: on the hub, the companion's Channels → WhatsApp → **Show a QR code** (scan it in WhatsApp → Settings → Linked
devices → Link a device) or **Link with a code** (on the phone itself: type the number, then the 8-character code in
WhatsApp → Linked devices → Link a device → Link with phone number instead). The hub drops a `whatsapp_link` ask; the
companion asks the bridge and writes `whatsapp-link.json` for the hub (only the companion's owner sees it) until the
phone is linked. The channel stays `pairing` until then, and its detail says `not linked`, `linking` or `logged out`;
a ban or a locked number shows as `down` with WhatsApp's reason, and sends wait until it is lifted. The session lives
in `<data>/whatsapp/<name>`, outside the folder the hub reads; taking WhatsApp off a companion logs the device out and
archives it.

### Pull request reviews (optional)

Create a GitHub App (Settings → Developer settings → GitHub Apps → New), no webhook, with these repository
permissions:

| Permission | Access | Why |
|---|---|---|
| Contents | Read and write | read the code; write only to the QA screenshots repository, and to merge a Docket pull request the owner approved |
| Pull requests | Read and write | the review, inline comments, edits, resolving its threads; merging a Docket pull request |
| Issues | Read and write | the QA comment and reactions on the PR conversation |
| Checks | Read | CI state in the PR list |
| Metadata | Read | required |

Install it on the repositories (or the whole organization) it may review: the companion lists whatever the App can
see. Save its App id and a private key as `github-app-id.txt` and `github-app-key.pem`.

**Docket.** The owner's agent hands its Docket's pull requests here to review (`bot/docketreviews.py`, through
`<files>/docket/`), and after the owner's yes on the hub, to merge (a squash through GitHub's merge API). Merging needs
Contents: Read and write on that repository (GitHub → Settings → Developer settings → GitHub Apps → the App →
Permissions & events → Repository permissions; then accept the new permission on the installation). Without it the
agent tries its own GitHub sign-in, and otherwise the card says "merge it on GitHub".

**QA screenshots.** GitHub doesn't let an App upload images into comments, so screenshots are committed to a separate
private repository (create an empty one, install the App on it, and set "QA screenshots repository" on the hub).
Comments link the images at the exact commit; anything older than 60 days is pruned monthly by rewriting that
repository's history, so it stays small. Without one, the QA report still posts and lists its screenshots as not
attached.

## Changing your companion

This section is for the AI agent whose companion this is. Your checkout is `/workspace/companions/<name>/` (a git
repo; its `template` branch holds the agentlab template it came from). The running companion executes exactly this
checkout, so every change you commit and restart is live.

Template updates are merged in for you: the host adds each new template version to the `template` branch and merges
it into your branch (`chore: merge agentlab template <from>..<to>`) when your tree is clean and nothing conflicts,
restarts the companion and undoes that merge if it then fails to start. If the hub or `agentctl status` says the
update **needs merging**, the host starts a chat asking you to merge it: run `git merge template`, resolve the
conflicts keeping your behaviour and the template's fixes (take the template's version where both fix the same thing),
test, commit and restart. A bug you fix in the template's own code belongs in agentlab too: tell the person.

### Chat transport (since the Telegram companion app)

If you customised `bot/` and are merging this update, the code that talked to Slack now talks to `bot/chat.py`, which
picks `bot/slack.py` (or `bot/telegram.py`) from `COMPANION_APP` (`config.APP_ID`; `COMPANION_KIND` is its old name). Slack behaves as before. Port your changes like this:

- `slack.post / update / note_only / react / upload / download / fetch / replies / transcript / name / ...` become the
  same call on `chat`. `md`, `note`, `buttons`, `broadcast` (and the new `note_below`, `previews`, `find`) are
  keyword-only: `chat.post(ch, thread, text, md=...)`. State keys and stored fields (`thread_ts`, `ts`...) keep their
  names.
- Block Kit is gone from shared code: `md` is plain Markdown (mention with `chat.mention(uid)`, link with
  `[label](url)`, a channel with `chat.channel_ref(channel)`; on Slack a plain `@Full Name`, display name or unique
  first name of a member becomes a real mention as it is sent, outside code and links, never @here/@channel/@everyone),
  `note` is the small grey line, and buttons are tuples
  `(action, label, value, style)` passed as `buttons=[...]` instead of `slack.buttons(...)` blocks.
  `note_below=True` puts the note under the buttons; `previews=True` lets media links unfurl (cards always did).
- Button handlers: `chat.on_action('<id>', handler)` with one Action dict (`action`, `value`, `user`, `channel`, `ts`,
  `thread`) instead of `slack.app.action('<id>')(lambda ack, body: ...)`; the press is acknowledged for you.
  `errands.owner_action` wraps an Action handler the same way as before.
- `routing.route(msg)` takes the chat's Message dict (`shapes.Message`), not a raw Slack event: hand
  `msg['raw_text']` around where you handed `ev['text']`, and read the Slack event only in Slack-only code
  (`msg['native']`). The transport drops bots, edits and duplicates (`routing._seen`, `IGNORED` and
  `routing.tagged_by_edit` moved to `bot/slack.py`). `routing.replay` calls `chat.replay`.
- Messages read back (`chat.replies`, `chat.thread_messages`, and what `chat.transcript` and `chat.lead_up` take) are
  `shapes.ThreadMessage` dicts (`ts`, `user`, `name`, `text`, `raw_text`, `files`, `bot`, `me`, `mentioned`,
  `edited`, `deleted`, `notice`, `native`), not raw Slack messages; `slack.thread_message(m)` converts one.
- The mirror listens with `@chat.on_change` (every message event and every post, edit and upload);
  `mirror.noticed(ev)` is gone. Its Slack layout (the message's own blocks under a head line) moved to
  `bot/slack_mirror.py`; elsewhere a copy is Markdown.
- `publish.handler`, `slack.WORKSPACE` and `main._check_scopes` moved to `chat.serve()`, `chat.connect()` /
  `chat.workspace()` and `chat.check_setup()`; the heartbeat also says `app`.
- Uploads: `chat.upload(...)` (the comment is Markdown) returns the ts of its message where known, `find=True` waits
  for a top-level video's; `drafts._uploader`, `_shared_ts` and `SHARE_TRIES` moved to `bot/slack.py`,
  `chat.find_upload(channel, since)` is one history look, and caption edits go through `chat.update_caption`.
- `slack.Channel` and `slack.Json` moved to `bot/shapes.py`. Slack-only features (errands, team and dry-run modes,
  tags on others' messages, team review requests) use `chat.slack_module()` and check `chat.ACTS_AS_OWNER`; wording
  that names the app uses `chat.APP`, `chat.HISTORY` says whether a thread can be read back in full, and `chat.KNOWS_DELETIONS` whether the app reports deleted messages (the mirror marks a copy deleted only then).

Where things are:

| What | Where |
|---|---|
| Persona, wording of everything it tells you (the agent) | `bot/prompts.py` |
| Its name | `COMPANION_NAME` (set by the cluster config; ask the owner) |
| The company name, the default project | settings `org` and `default_project`: `companion settings <name> '{"org": "..."}'` or the hub |
| The chat app itself (Slack; Telegram; WhatsApp): one interface, ids, buttons, what comes in | `bot/chat.py` (the contract), `bot/slack.py`, `bot/telegram.py`, `bot/whatsapp.py` (and where WhatsApp may write: `_may_send`) |
| Which message goes where (tags, DMs, threads) | `bot/routing.py`, then `bot/requests.py` for the owner's tags on other people's messages (Slack) |
| A task: chat thread <-> T3 chat, progress lines, retries | `bot/tasks.py` (T3 access in `bot/t3.py`) |
| What the agent hands over (send.json: messages, polls, edits, approvals, logins) and its receipts | `bot/outbox.py` (intake), then `bot/posts.py`, `bot/polls.py`, `bot/errands.py`, `bot/cases.py` |
| Every message in and out, and what waits on the owner: items and their state machine | `bot/ledger.py` |
| Who a task is with, its case, its turn and phase | `bot/machine.py` |
| A conversation followed from the owner's DM (cases): its copy and its private thread, rendered from the ledger | `bot/cases.py`, the copy in `bot/mirror.py` (Slack layout: `bot/slack_mirror.py`) |
| Buttons | `chat.on_action('<id>', handler)` next to the feature (e.g. the end of `bot/errands.py`) |
| Settings the owner sees on the hub | `SCHEMA` in `bot/config.py`, read with `COMP.setting('<key>')` |
| Each chat app's connection as the hub shows it (needs setup, pairing, connecting, live, down) | the `channels` table, written by `publish._channels` through `bot/fsm.py` `CHANNEL` |
| Where a notice to the owner goes (an approval card, a question, a turn's end, a review batch; answers always stay where they were asked), and the owner's DM when no conversation says (work from the hub, the hub's "Send me a test") | `bot/notices.py`, asking `policy.py` with what the owner set on the hub (`config.db` `notice_prefs` and `routing_rules`: a matching notify rule beats the kind's preference; none set: where the work started). An `approval` rule makes every post of matching work wait for the owner's preview (`notices.needs_approval`, read by `tasks.start` and `asks.start`); a `post` rule offers a finished turn's result to its channel as a ledger message the owner previews (`tasks._post_by_rule`, then `posts.offer`) |
| What the owner sets on the hub (the home app, paused apps) | `config.db`, written by the hub only, read through `COMP.config()`; `chat.home()`, `chat.PAUSED` (read at start: pausing restarts it; a paused app is not served and `chat` refuses every send to it) |
| The owner's standing instructions (the companion's, each app's, an `instructions` rule's), labelled at the end of new work's first prompt | `config.db` `instructions`, read by `config.instructions`; `tasks.instructions_for` (tasks, hub asks, errands) and `prompts.instructions` |
| A channel's features the owner turns on or off on its hub card (errands from the owner's Slack conversations, Telegram topics as task threads, the word that calls it on WhatsApp) | `config.FEATURES`, by the transport capability that makes each possible; `chat.features(app)` (written to the `channels` row), `config.feature(app, key)` (the owner's choice in `config.db` `channel_features`, else the default) |
| Pull request review and QA | `bot/reviews.py` (Slack and hub side), `reviewer/` (GitHub side, the review brief in `reviewer/prompt.py`) |
| The poll loop (anything periodic) | `bot/main.py` |

How to add something:

- **A new command or behaviour in the chat app**: add a branch in `routing.route` (or a word check in `tasks`), do the
  work in a module of its own through `bot/chat.py`, and run slow parts with `jobs.run_later` so the app's handler
  returns at once.
- **Something periodic**: a `tick()` in your module, called from `main.poll` inside `jobs.guarded`.
- **A new setting**: add it to `SCHEMA`; the hub shows it, and `COMP.setting` re-reads it live.
- **A dependency**: add it to `requirements.txt`; the next restart installs it.
- **Never** give the agent a way to send to Slack or GitHub directly: it writes files, the companion checks and sends.

Then:

1. Add or change a test in `tests/` (they fake Slack, T3 and GitHub; look at a neighbouring test).
2. `companion test <name>` runs the checkout's tests. Fix until they pass.
3. Commit (`git commit -am "<what and why>"`): the commit is the companion's version, shown in its status.
4. `companion restart <name>` restarts it on your checkout; `companion status <name>` and `companion logs <name>`
   show whether it came up. If it doesn't, read the log, fix, and restart again (`git revert` gets you back).

Settings and secrets (tokens, the GitHub App) are the owner's: they change them on the hub, not you.

`base/run.py` is baked into the image: editing it here changes nothing.

## Development

From the checkout root:

```
pip install -r requirements.txt pytest
python -m pytest -q
docker build -t agentlab/companion .   # the base image (agentlab repo only)
```

Tests replace Slack, T3 and GitHub with recording fakes; nothing leaves the machine.
