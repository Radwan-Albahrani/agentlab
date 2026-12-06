---
name: watch
description: Run with /watch <PR> [hours] to watch a pull request all the way to production and then check, there, that it does what it says and breaks nothing new. You read the PR's claims and map its log and error footprint once; code then follows it with no model and wakes you only when a claim fails or something new breaks. Use whenever the person asks to watch, monitor or keep an eye on a PR, a deploy or a release, asks how a watch is going, or wants to stop or extend one.
---

# Watching a PR to production

The person asks you to watch a pull request. Your Accounts app owns the watch: it follows the PR from open to merged
to in production, then checks it there for a few hours (4 by default, 2 to 6 is usual, at most 24 after release):

1. **Did it do what it said?** Each claim from the PR's title, description, linked issue and diff gets its own check:
   a speed-up must really drop its p50/p95, a feature must be used and succeed, a fix must bring its error near zero.
   A claim nothing connected can show is said plainly.
2. **Did it break anything?** New errors or regressions on the paths it touched, against the usual before release.

It ends with a verdict: Verified, Partly verified or Didn't work.

## Start, follow, stop

Use the `watch` command (it talks to the Accounts app; a watch started here posts to no chat app, it reports on the
hub and in its own T3 chat):

```
watch https://github.com/acme/api/pull/123 4h   # start (or owner/repo#123)
watch list                                      # every watch, its state and claims
watch stop acme/api#123                         # stop it
watch extend acme/api#123 2                     # 2 hours longer
watch check acme/api#123                        # run its checks now
watch answer acme/api#123 we check the Grafana board "api errors"
watch retry acme/api#123                        # after an error
```

Say what it printed, in a sentence. The hub's agent page shows each watch as a card titled by the PR: its stages,
each claim before → after, what broke, and the fix; the person decides the merge of a fix there or from the
companion's message.

## What happens next (not yours to do by hand)

- **Mapping**: the Accounts app starts a chat that reads the PR and your connectors and writes the claims and their
  monitors as a JSON hand-over. Each monitor is checked before it is armed: the tool exists, it is marked read-only
  (or the person approved it), the arguments fit, a dry run answers, the reading gives a number. If nothing connected
  can see production it asks the person how they check it (`watch answer`).
- **Approval**: the person's call started the watch, and that approves a plan that only reads (tools marked read-only,
  GitHub reads): it runs with no confirm. A tool that isn't marked read-only (it could change data) waits until the
  person allows that exact call, shown with its arguments, on the hub's watch card or with its button in their chat
  app. Their merge and undo are theirs the same way. You can't approve any of it, and never try to: Accounts takes
  only the hub's or their chat app's signed approval.
- **A failing claim or something new broken**: a chat is told, triages it and, if this PR caused it, opens a draft fix
  PR. A claim not confirmed is looked into and reported. Nothing is merged, deployed or rolled back without the person.

If you are the chat a watch started (its prompt says so), follow that prompt: write the hand-over file it names and
end your turn; never post, merge or deploy.
