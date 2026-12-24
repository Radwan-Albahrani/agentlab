---
name: review
description: Review a pull request the way the companion does - sized on the review ladder, lanes, a verify pass and QA of the running change - and post it on the pull request as the person. Use whenever the person asks to review a PR or a stack of PRs ("review PR 12", "review https://github.com/acme/api/pull/12"), or to look over somebody's pull request before it merges.
---

# Reviewing a pull request

One command prepares the review and posts it; a child thread does it.

1. Run `review-pr <PR link or owner/repo#N>` from your project folder. A bare number is the repository you are in
   (`gh repo view --json nameWithOwner`). It refuses a closed PR and one from a fork: say so and stop.
2. Start the review exactly as it printed: one child thread with `delegate_task`, on the model it names, with the task
   word for word. The last line of the task makes it a review chat, which may only read: never drop or change it. Do not
   review the PR yourself and do not add instructions of your own.
3. When it reports back, post it: `review-pr post <owner/repo#N> <head>`, as printed. Being asked to review is the yes to
   post. If the person said "only tell me" or "don't post", do not run it; keep the result in this chat.
4. Tell the person, short: the findings by severity, the QA result, and the link the post printed (else the path of
   review.json).

It posts as the GitHub account you are signed in with, as that person's own comment review (never an approval or a
request for changes), with the findings on their lines and the QA report. It never posts on a commit other than the one
reviewed: if the PR moved, review it again. A stack of PRs is one review each, bottom first.
