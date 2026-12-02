"""Explicit state machines for the companion's records (plain dicts, saved as JSON by state.py).

Each Machine names its states (S, a Literal in shapes.py) and the moves between them. A record's state changes only
as `rec['state'] = MACHINE.to(rec.get('state'), new)`: to() refuses any move not listed with IllegalStateError, a
bug, never something to work around. machine.py (tasks), ledger.py (items) and the machines below are the whole of
the companion's lifecycle state."""

from collections.abc import Mapping

from tables import ChannelState, DecisionState

from .shapes import AskState, CopyState, DraftState, FileState, PollState, RetryState, ReviewState, StackState


class IllegalStateError(ValueError):
    """A state or move a machine does not allow."""


class Machine[S: str]:
    """The states S of one kind of record and the moves between them."""

    def __init__(self, name: str, moves: Mapping[S, tuple[S, ...]]) -> None:
        self.name = name
        self.moves = {k: frozenset(v) for k, v in moves.items()}
        self._known: dict[str, S] = {s: s for s in self.moves}
        for to in self.moves.values():
            if not to <= self.moves.keys():
                raise IllegalStateError(f'{name}: a move to an unknown state {sorted(to - self.moves.keys())}')

    def of(self, state: str | None) -> S:
        """A stored state, checked: anything the machine doesn't name raises."""
        if state is None or state not in self._known:
            raise IllegalStateError(f'{self.name} in no known state: {state!r}')
        return self._known[state]

    def is_(self, state: str | None, *states: S) -> bool:
        return self.of(state) in states

    def first(self, state: str) -> S:
        """The state a new record starts in (or an old record is read as)."""
        return self.of(state)

    def can(self, state: str | None, to: S) -> bool:
        return to in self.moves[self.of(state)]

    def to(self, state: str | None, new: S) -> S:
        """`new`, when the machine allows the move from `state` to it."""
        old = self.of(state)
        if new not in self.moves[old]:
            raise IllegalStateError(f'{self.name}: {old} -> {new}')
        return new


# A product-update draft (drafts.py), by its folder.
#   pending   previewed to the owner, not posted
#   posted    in the channel
#   revising  the owner asked to change the posted update; a chat is rewriting it
#   editing   the rewrite is previewed: update the post in place, or keep it
#   discarded the owner threw the draft away
DRAFT: Machine[DraftState] = Machine(
    'draft',
    {
        'pending': ('posted', 'discarded'),
        'posted': ('revising',),
        'revising': ('editing',),
        'editing': ('posted',),
        'discarded': (),
    },
)

# A decision the hub answered (decisions.py). Waiting ones come from where they live (the ledger, the requests
# inbox, the drafts); only the hub's answer is a record here:
#   deciding  the hub said yes or no; the same handler as the chat app's button is running
#   approved / declined  it ran and the decision took
#   stale     it was no longer waiting (decided in the chat app, replaced, withdrawn): nothing was done
#   failed    the handler raised; the decision still waits in the chat app
DECISION: Machine[DecisionState] = Machine(
    'decision',
    {
        'waiting': ('deciding',),
        'deciding': ('approved', 'declined', 'stale', 'failed'),
        'approved': (),
        'declined': (),
        'stale': (),
        'failed': (),
    },
)

# A chat app's connection (publish.py, the channels table; tables.ChannelState says what each state means). An app
# starts in needs_setup, paused or connecting, and every state reaches those; the rest is the beat's. A paused or unset
# app is never live at once, and a lost connection comes back through connecting, never straight to pairing.
CHANNEL: Machine[ChannelState] = Machine(
    'channel',
    {
        'needs_setup': ('connecting', 'paused'),
        'connecting': ('pairing', 'live', 'down', 'needs_setup', 'paused'),
        'pairing': ('live', 'down', 'connecting', 'needs_setup', 'paused'),
        'live': ('down', 'pairing', 'connecting', 'needs_setup', 'paused'),
        'down': ('live', 'connecting', 'needs_setup', 'paused'),
        'paused': ('connecting', 'needs_setup'),
    },
)

# An ask in the requests channel (inbox.py): the owner approves or declines it once.
ASK: Machine[AskState] = Machine('ask', {'pending': ('approved', 'declined'), 'approved': (), 'declined': ()})

# A pull request in a review batch (reviews.py), as its card line shows it.
#   queued     waiting for a free slot          reviewing  its chat is running
#   waiting    the chat asked the owner         paused     the chat waits out a usage limit
#   asked      the run ended on a question      approved | changes  the review was published
#   failed     it couldn't start, or ended without publishing           stopped  someone stopped it
# asked, failed and stopped reopen when the chat runs again (answered, resumed, or carried on after a restart), or end
# otherwise after all, its verdict too when it published one; a published review publishes again when re-run.
_LIVE: tuple[ReviewState, ...] = ('reviewing', 'waiting', 'paused')
REVIEW_ENDS: tuple[ReviewState, ...] = ('approved', 'changes', 'failed', 'stopped', 'asked')  # it has a verdict
_REOPENS: tuple[ReviewState, ...] = (*_LIVE, 'asked', 'failed', 'stopped')
REVIEW: Machine[ReviewState] = Machine(
    'review',
    {
        'queued': ('reviewing', 'failed'),
        **{s: tuple(x for x in _LIVE + REVIEW_ENDS if x != s) for s in _REOPENS},
        'approved': ('approved', 'changes'),
        'changes': ('approved', 'changes'),
    },
)

# A GitHub stack under review (reviews.py, state['review_stacks']): one PR at a time, bottom up.
#   reviewing  a PR of it is queued or under review (current), or the next one is about to be taken
#   done       every open PR of it was reviewed (or already had been since it started)
#   stopped    someone stopped the review of its current PR: the rest is left alone
STACK: Machine[StackState] = Machine('stack', {'reviewing': ('done', 'stopped'), 'done': (), 'stopped': ()})

# A file the agent attached to a message (attachments.py, a ledger item's "attachments"): the gate decides the first
# state, the message's fate the last. ledger.move refuses to send a message while a file of it is still ready.
#   ready     it passed the gate (allowed type, size, in the outbox) and goes when its message goes
#   held      the gate kept it back: it never leaves
#   sent      it went with its message
#   failed    its message went, the upload did not
#   withheld  its message never went (refused, rejected, replaced, failed, dry run)
ATTACHMENT: Machine[FileState] = Machine(
    'attachment',
    {'ready': ('sent', 'failed', 'withheld'), 'held': (), 'sent': (), 'failed': (), 'withheld': ()},
)

# A task's automatic retry after a transient model failure (tasks.retry_transient), task['retry']: {state, count, at}.
#   idle     nothing pending (count: the retries this turn so far)
#   waiting  "continue" is due at `at`
#   sent     "continue" went at `at`; the chat gets a grace period to start running before anything else is decided
RETRY: Machine[RetryState] = Machine('retry', {'idle': ('waiting',), 'waiting': ('sent', 'idle'), 'sent': ('idle',)})

# A poll (polls.py): open until it closes, by its time, the owner, or the hub.
POLL: Machine[PollState] = Machine('poll', {'open': ('closed',), 'closed': ()})

# One message of a colleague's thread, copied into the case's copy thread (mirror.py), task['mirror']['copies'].
#   copied   the copy shows the message as it is
#   edited   the message was edited since; the copy shows the edit
#   deleted  the message was deleted; the copy says so
#   failed   Slack refused the copy; the next sync tries again, so the copies keep the thread's order
COPY: Machine[CopyState] = Machine(
    'copy',
    {
        'copied': ('edited', 'deleted'),
        'edited': ('edited', 'deleted'),
        'deleted': (),
        'failed': ('copied', 'failed', 'deleted'),
    },
)
