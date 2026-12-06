---
name: watch
description: Run with /watch <PR> [hours] to watch a pull request once it reaches production. You map the PR's log and error footprint once, then code watches it with no model for a few hours after release and wakes you only when something unusual happens. Use whenever the person asks to watch, monitor or keep an eye on a PR, a deploy or a release, asks how a watch is going, or wants to stop, extend or confirm one.
---

# Watching a PR after release

The person asks you to watch a pull request through its release. Your Accounts app owns the watch: it waits for the
PR to merge and reach production, runs model-free monitors over your connected tools for a few hours (4 by default,
2 to 6 is usual, at most 24 after release), and starts a turn in a chat of its own only when a monitor fires.

## Start, follow, stop

Use the `watch` command (it talks to the Accounts app; nothing here posts to chat apps):

```
watch https://github.com/acme/api/pull/123 4h   # start (or owner/repo#123)
watch list                                      # every watch and its state
watch stop acme/api#123                         # stop it
watch extend acme/api#123 2                     # 2 hours longer
watch check acme/api#123                        # run its checks now
watch confirm acme/api#123                      # confirm the repository's release setup
watch answer acme/api#123 we check the Grafana board "api errors"
watch retry acme/api#123                        # after an error
```

Say what it printed, in a sentence. The hub's agent page shows each watch as a card (its monitors, sparklines, hits
and the fix); the person decides the merge of a fix there or from the companion's message.

## What happens next (not yours to do by hand)

- **Mapping**: the Accounts app starts a chat that reads the PR and your connectors and writes monitors as a JSON
  hand-over. Each is checked before it is armed: the tool exists, the arguments fit, a dry run answers, the reading
  gives a number. If nothing connected can see production it asks the person how they check it (`watch answer`).
- **First watch on a repository**: the person confirms once how its production deploys show (`watch confirm`).
- **A hit**: a chat is told what fired, triages it and, if this PR caused it, opens a draft fix PR. Nothing is merged,
  deployed or rolled back without the person.

If you are the chat a watch started (its prompt says so), follow that prompt: write the hand-over file it names and
end your turn; never post, merge or deploy.
