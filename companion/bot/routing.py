"""Routes each chat message (chat.on_message: new words, deduplicated, edits and bots dropped by the transport); the
owner and people they gave access give work, anyone else gets one refusal."""

from . import cases, chat, drafts, inbox, jobs, machine, requests, reviews, tasks
from .config import COMP, dry_run, feature, has_access, is_owner, requests_channel
from .shapes import Message
from .state import key, save, state


def _refuse(channel: str, thread_ts: str, user: str | None) -> None:
    # A public bot (Telegram): once per person, wherever they write, and no name of the owner (anyone can find it and
    # write to it); else (Slack): once per thread, naming the owner (a colleague in the workspace)
    public = chat.public_bot(channel)
    k = f'user:{user}' if public else key(channel, thread_ts)
    if k in state['refused']:
        return
    state['refused'].append(k)
    save()
    can = ', but I can review a pull request: send me its GitHub link' if _reviews_from(user) else ''
    if public:
        chat.post(channel, thread_ts, f"Hi, I'm a private assistant and only take tasks from my owner{can}.")
    else:
        chat.post(
            channel,
            thread_ts,
            f'Hi {chat.mention(str(user))}, I only take tasks from {chat.mention(chat.owner(channel))}{can}.',
        )


def _reviews_from(user: str | None) -> bool:
    """Can this colleague ask for pull request reviews (the hub's setting; never in dry run)?"""
    who = COMP.setting('review_requests')
    if is_owner(user) or dry_run() or who == 'off':
        return False
    team = (
        who == 'team' and user is not None and chat.slack_module(user) is not None
    )  # who is a member: Slack's workspace says
    return has_access(user) or (team and requests.team_member(str(user)))


def _topic_dm(ch: str, in_dm: bool, thr: str | None) -> bool:
    """Where a private chat's threads are topics (Telegram), each is a task's thread, so a message in one that has no
    task (finished or pruned, or a topic the person made) starts one there. (On Slack a DM thread without a task is left
    alone.)"""
    return in_dm and bool(thr) and chat.topics(ch)


def _own_dm(ch: str) -> bool:
    """The bot's own private chat, not one only the owner's token sees (Slack: the owner's DMs with others)."""
    return requests.own_dm(ch) if chat.slack_module(ch) else True


def _bot_reads(msg: Message) -> bool:
    """Can the bot read and post where this message is?"""
    native = msg['native'] or {}
    if native.get('channel_type') in ('im', 'mpim') or msg['dm']:
        return _own_dm(msg['channel'])
    return chat.bot_in(msg['channel'])


def route(msg: Message) -> None:
    ch, ts, user, thr = msg['channel'], msg['ts'], msg['user'], msg['thread']
    in_dm, mentioned, text, files = msg['dm'], msg['mentioned'], msg['raw_text'], msg['files'] or None
    ev = msg['native'] or {}  # the transport's own event: only the owner-acting (Slack) features read it
    tts = thr or ts
    followed = thr and state['tasks'].get(key(ch, thr))
    if followed:  # a case follows its whole thread, whoever writes and whether or not they tag the companion
        cases.in_thread(followed, msg)
    if ch == requests_channel() and inbox.route(msg):
        return
    owner_tag = mentioned and is_owner(user) and chat.acts_as_owner(ch)
    if owner_tag and ev.get('channel_type') in ('im', 'mpim') and not requests.own_dm(ch):
        jobs.run_later(requests.tagged_in_dm, ev)
        return
    if (
        owner_tag
        and thr
        and not in_dm
        and key(ch, thr) not in state['tasks']
        and not reviews.in_thread(ch, thr)
        and requests.thread_root_user(ch, thr) not in (chat.owner(ch), None)
    ):
        jobs.run_later(requests.tagged_in_thread, ev)
        return
    if not (mentioned or (in_dm and _own_dm(ch))):
        if chat.acts_as_owner(ch) and feature(chat.app_of(ch), 'errands'):  # the owner can turn errands off
            requests.notice(ev)
        return
    if (
        not is_owner(user)
        and key(ch, tts) not in state['tasks']
        and _reviews_from(user)
        and _bot_reads(msg)
        and reviews.from_slack(ch, tts, ts, text, by=user, any_words=not has_access(user))
    ):
        return
    if not has_access(user):
        if not in_dm or _own_dm(ch):
            _refuse(ch, tts, user)
        return
    if not is_owner(user):
        task = state['tasks'].get(key(ch, tts))
        if not task and mentioned and chat.acts_as_owner(ch) and not _bot_reads(msg):
            jobs.run_later(requests.guest_tagged, ev)
            return
        if task:
            jobs.run_later(tasks.follow_up, task, text, files, ts, 'thread', user)
        elif mentioned or not thr or _topic_dm(ch, in_dm, thr):
            jobs.run_later(tasks.start, ch, tts, ts, text, None, user)
        return
    found = cases.at(ch, thr) if in_dm and thr and key(ch, thr) not in state['tasks'] else None
    case = found[0] if found else None
    if found and found[1] == 'copy' and machine.split(found[0]):  # the copy stays a copy: taken as written in 🔒
        cases.moved(found[0], text, ts)
    if case and not files and tasks.is_side_question(chat.ask(text).strip()):
        jobs.run_later(tasks.side_reply, case, chat.ask(text).strip(), ts, 'case')
        return
    if case and machine.running(case) and machine.asking(case):  # the agent asked the owner there: the answer
        cases.heard(case, str(user), text, files, private=True)
        jobs.run_later(tasks.follow_up, case, text, files, ts, 'case')
        return
    if case:  # the owner talking to the companion about a colleague's conversation: private
        jobs.run_later(cases.ask, case, text, files, ts)
        return
    card = in_dm and thr and inbox.card_of(ch, thr)
    if card:  # an ask not taken on (yet): the owner's words go to the colleague
        jobs.run_later(inbox.relay, card, text, ts)
        return
    dkey, draft = drafts.for_thread(ch, tts)
    if draft and thr and dkey is not None:
        jobs.run_later(drafts.revise, dkey, draft, text, ts)
        return
    task = state['tasks'].get(key(ch, tts))
    review = thr and (mentioned or in_dm) and reviews.for_reply(ch, thr, text, others=bool(task))
    if review == 'which':
        jobs.run_later(reviews.which, ch, tts)  # tts is thr here: a review only answers in a thread
    elif review:
        jobs.run_later(reviews.answer, review, text, files, ts)
    elif task and (mentioned or in_dm):
        jobs.run_later(tasks.follow_up, task, text, files, ts, 'thread')
    elif mentioned and not in_dm and not chat.bot_in(ch):
        requests.await_invite({'channel': ch, 'ts': ts, 'thread_ts': thr, 'text': text})
    elif (mentioned or (in_dm and not thr) or _topic_dm(ch, in_dm, thr)) and not reviews.from_slack(ch, tts, ts, text):
        jobs.run_later(tasks.start, ch, tts, ts, text)


def replay(channel: str) -> None:
    """Handle a private chat's messages since the companion's last reply: ones it missed (it couldn't see them)."""
    chat.replay(channel)


chat.on_message(route)
