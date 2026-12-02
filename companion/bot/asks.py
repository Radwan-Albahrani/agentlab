"""Handles the hub's asks (tables.HubAsk); an ask without a type becomes a task in the owner's DM with the companion."""

from typing import assert_never

from tables import HubAsk

from . import cases, chat, decisions, jobs, machine, notices, polls, projects, prompts, publish, reviews, t3, tasks
from .config import COMP, log
from .state import key, lock, new_task, state
from .text import first_sentence, quote


def tick() -> None:
    for ask in COMP.take_asks():
        kind = ask.get('type')
        match kind:
            case None:
                jobs.run_later(start, ask)
            case 'poll':
                with lock:
                    polls.change(ask)
            case 'pulls':
                jobs.run_later(refresh_pulls)
            case 'channels':
                jobs.run_later(refresh_channels)
            case 'remirror':
                jobs.run_later(remirror, str(ask.get('task') or ''))
            case 'decide':
                jobs.run_later(decide, str(ask.get('decision') or ''), ask.get('approve') is True)
            case 'change':
                jobs.run_later(change, str(ask.get('decision') or ''), str(ask.get('text') or ''))
            case 'test':
                jobs.run_later(notices.test, str(ask.get('app') or ''))
            case 'whatsapp_link':
                wa = chat.whatsapp_module()
                if wa:
                    jobs.run_later(wa.link_device, str(ask.get('phone') or ''))
                else:
                    COMP.event('failed', 'Not linked', detail='It does not run WhatsApp now', ok=False)
            case 'review':
                with lock:
                    problem = reviews.request(str(ask.get('repo') or ''), int(ask.get('number') or 0))
                if problem:
                    COMP.event(
                        'failed', f'Could not review {ask.get("repo")}#{ask.get("number")}', detail=problem, ok=False
                    )
            case _:
                assert_never(kind)


def remirror(k: str) -> None:
    """Copy a case's thread again under a new head; its old copy thread is deleted as it goes."""
    task = state['tasks'].get(k)
    done = cases.rebuild_copy(task) if task else False
    COMP.event('settings', 'Case copied again' if done else 'Case not copied again', detail=k, ok=done)


def refresh_pulls() -> None:
    """Re-read open pull requests and publish them at once."""
    reviews.refresh()
    publish.now()


def decide(decision: str, approve: bool) -> None:
    """The owner's yes or no from the hub, run like the chat app's button, then shown at once."""
    if decision:
        decisions.answer(decision, approve)
        publish.now()


def change(decision: str, text: str) -> None:
    """The owner's one-line change from the hub instead of a yes or no, sent back to be redone, then shown at once."""
    if decision:
        decisions.change(decision, text)
        publish.now()


def refresh_channels() -> None:
    """Re-read the chat app's channels (a hub search found none: maybe one it was just invited to) and publish at once."""
    chat.forget_channels()
    publish.now()


def start(ask: HubAsk) -> None:
    text = str(ask.get('text') or '').strip()[:4000]
    if not text:
        return
    channel = str(ask.get('channel') or '')
    where = chat.channel_ref(channel) if channel else 'a channel the agent picks'
    dm = notices.dm(channel)  # in the app it posts to, else home
    owner = chat.owner(dm)
    where_to = projects.route('ask', text, '', chat.channel_name(channel) if channel else '')
    # off on the hub, unless a routing rule says this work always waits for the owner
    work = notices.about(dm, 'post', project=where_to['project'], text=text)
    review = ask.get('review') is not False or notices.needs_approval(work)
    head, _ = chat.start_thread(
        dm,
        f'From the hub: {first_sentence(text, 60)}',
        f'From the hub: {first_sentence(text, 120)}',
        md=f':inbox_tray: **From the hub** · for {where}\n' + quote(text),
        note='Working on it. '
        + ('You see the post here before it goes out.' if review else 'It goes out without asking you.'),
    )
    if not head:
        COMP.event(
            'failed',
            f'Could not take: {first_sentence(text, 80)}',
            detail=f'{chat.app_name(dm)} refused the DM',
            ok=False,
        )
        return
    title = first_sentence(text, 70).rstrip('.')
    folder = f'ask-{head.replace(".", "")}'
    member = [c for c in chat.channels() if c['member']]
    prompt = prompts.ask(text, chat.name(owner), channel, member, folder, review, polls.for_prompt())
    prompt += tasks.instructions_for(dm, work)
    tid, err = t3.start_thread(where_to['project'], title, prompt)
    if not tid:
        chat.post(dm, head, f"Couldn't start: {err}", md=f":warning: I couldn't start on it: {err}")
        COMP.event('failed', f'Could not start: {title}', task=key(dm, head), detail=err, ok=False)
        return
    t = new_task(
        dm,
        head,
        tid,
        title,
        folder,
        head,
        tasks.post_line(dm, head, tasks.THINKING),
        where_to,
        preview=review,
        audit=tasks.audit(owner, 'from the hub'),
        party=machine.party_of(owner=owner),
    )
    machine.begin_turn(t, 'owner', 'thread')
    log('ask started', tid)
    COMP.event('started', title, task=key(dm, head), detail='from the hub')
