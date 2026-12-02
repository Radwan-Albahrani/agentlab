"""Product-update drafts (product-updates/<id>/: update.md, images or a video, ready.json written last), previewed to
the owner."""

import json
import os
import re
import time
from collections.abc import Iterable

from . import buttons, chat, notices, projects, prompts, t3
from .config import AGENT_FILES, COMP, FILES, NAME, OWNER, log, publish_channel
from .fsm import DRAFT
from .shapes import Button, Draft, Json, Posted
from .state import lock, save, state
from .text import first_sentence, quote

DRAFTS = os.path.join(FILES, 'product-updates')
AGENT_DRAFTS = f'{AGENT_FILES}/product-updates'
IMAGE_REF = re.compile(r'^[ \t]*!\[[^\]]*\]\([^)]*\)[ \t]*\n?', re.M)


VIDEOS = ('.mp4', '.mov', '.webm')
MAX_MB = 200  # Slack takes up to 1 GB; a weekly update's video is 20-50 MB, so anything near this is a mistake


def text_of(d: str) -> str:
    """The draft folder `d`'s update.md without its image lines."""
    with open(os.path.join(d, 'update.md'), encoding='utf-8') as f:
        text = f.read()
    return re.sub(r'\n{3,}', '\n\n', IMAGE_REF.sub('', text)).strip()


def _files(d: str, meta: Json) -> tuple[str, list[str]]:
    """text_of(d), and the attachments: ready.json's "images" as given, else any videos then images."""
    videos = sorted(f for f in os.listdir(d) if f.lower().endswith(VIDEOS))
    imgs = meta.get('images') or videos + sorted(
        f for f in os.listdir(d) if f.lower().endswith(('.png', '.jpg', '.jpeg', '.gif', '.webp'))
    )
    text = text_of(d)
    return text, [os.path.join(d, f) for f in imgs if os.path.isfile(os.path.join(d, f))]


def has_video(paths: Iterable[str]) -> bool:
    return any(p.lower().endswith(VIDEOS) for p in paths)


def _too_big(paths: Iterable[str]) -> str:
    """Why these can't be uploaded, or ''."""
    for p in paths:
        mb = os.path.getsize(p) / 2**20
        if mb > MAX_MB:
            return f'{os.path.basename(p)} is {mb:.0f} MB, over the {MAX_MB} MB upload cap. Make it smaller, then rewrite ready.json.'
    return ''


def _send(channel: str, text_md: str, images: list[str], thread_ts: str | None = None) -> Posted:
    """Post text plus screenshots (or a video) as one message; returns where it landed."""
    if images:
        if problem := _too_big(images):
            raise ValueError(problem)
        since = time.time() - 5
        landed = chat.upload(channel, thread_ts, images, comment=text_md, find=not thread_ts)  # a video: processed
        ts = None if thread_ts else landed or _find_upload(channel, since)
        return {'channel': channel, 'ts': ts, 'files': True}
    return {'channel': channel, 'ts': chat.post(channel, thread_ts, first_sentence(text_md, 300), md=text_md)}


_refused: dict[str, float] = {}  # draft key -> the ready.json mtime already reported as too big to preview


def _find_upload(channel: str, since: float, tries: int = 5) -> str | None:
    """The ts of the bot's newest message with files since `since`, when the upload didn't say."""
    for i in range(tries):
        ts = chat.find_upload(channel, since)
        if ts:
            return ts
        if i < tries - 1:
            time.sleep(1)  # the message appears shortly after the upload returns
    return None


def _edit(st: Draft, text_md: str) -> str:
    """Rewrite the posted message in place."""
    p: Posted = st.get('posted') or {'channel': publish_channel(), 'ts': None, 'files': True}
    if not p['ts']:
        thread = st['thread']
        p['ts'] = _find_upload(p['channel'], float(thread), tries=1) if thread else None
        if not p['ts']:
            raise RuntimeError(f"couldn't find the posted message in {chat.channel_ref(p['channel'])}")
        st['posted'] = p
    if p.get('files'):
        chat.update_caption(p['channel'], p['ts'], text_md)
    else:
        chat.update(p['channel'], p['ts'], first_sentence(text_md, 300), md=text_md)
    return p['channel']


def _buttons(key: str, rev: int, st: Draft, video: bool = False, dm: str = '') -> tuple[str, str, list[Button]]:
    """(head, foot, buttons) of the message that posts or discards the draft in `dm`; the foot goes under the
    buttons."""
    if DRAFT.is_(st.get('status'), 'editing'):
        ch = st['posted']['channel'] if 'posted' in st else publish_channel()
        head, go, stop = (
            f'**Edit of the post in {chat.channel_ref(ch)}** · revision {rev}',
            'Update the post',
            'Keep it as it is',
        )
        kept = 'the attachments (screenshots or video) stay' if video else 'the screenshots stay'
        foot = f'Updates the text in place; {kept} as posted. {chat.reply_here(dm, "Reply here")} to change something.'
    else:
        head, go, stop = (
            f'**Draft for {chat.channel_ref(publish_channel())}** · revision {rev}',
            'Post to the channel',
            'Discard',
        )
        foot = f'{chat.reply_here(dm, "Reply in this thread")} to change something.'
    return head, foot, [('draft_post', go, key, 'primary'), ('draft_discard', stop, key, None)]


def tick() -> None:
    if not os.path.isdir(DRAFTS):
        return
    for key in sorted(os.listdir(DRAFTS)):
        d = os.path.join(DRAFTS, key)
        try:
            ready = os.path.join(d, 'ready.json')
            with open(ready) as f:
                meta = json.load(f)
            mtime = os.path.getmtime(ready)
        except OSError, ValueError:
            continue
        rev = int(meta.get('revision', 1))
        st = state['drafts'].get(key)
        if st and mtime <= st.get('mtime', 0):
            continue
        if st and DRAFT.is_(st.get('status'), 'revising'):
            st['status'] = DRAFT.to(st.get('status'), 'editing')
        elif st and DRAFT.is_(
            st.get('status'), 'posted', 'discarded'
        ):  # a new run into a finished draft's folder: a new draft
            state['drafts'].pop(key)
            st = None
        if st and rev <= st['revision']:
            rev = st['revision'] + 1
        text_md, images = _files(d, meta)
        # a draft's thread stays where it began; a new one goes where approvals go, from the app it posts to
        to = publish_channel() or None
        title = str(meta.get('title', key))
        dm = st['dm'] if st else notices.place('approval', where=to, ev=notices.about(to, 'post', text=title))[0]
        if problem := _too_big(images):
            if _refused.get(key) != mtime:
                _refused[key] = mtime
                chat.post(
                    dm,
                    st['thread'] if st else None,
                    f'Product update draft {key} not previewed',
                    md=f":warning: **Product update draft {key} can't be previewed:** {problem}",
                )
                log('draft refused', key, problem)
            continue
        if not st:
            head, _ = chat.start_thread(
                dm,
                f'Product update: {meta.get("title", key)}',
                f'Product update draft: {meta.get("title", key)}',
                md=f'**:newspaper: Product update draft ready:** {meta.get("title", key)}',
                note='The preview below is exactly what will be posted.',
            )
            st = state['drafts'][key] = {'revision': 0, 'dm': dm, 'thread': head, 'buttons': None}
            st['status'] = DRAFT.first('pending')
        else:
            chat.post(dm, st['thread'], 'Revised draft', note=f':pencil2: Revision {rev}')
        _send(dm, text_md, images, st['thread'])
        if old := st.get('buttons'):
            chat.update(
                dm,
                old,
                'Replaced by a newer revision',
                note=f'Revision {st["revision"]}: replaced by revision {rev}.',
            )
        head_md, foot, choices = _buttons(key, rev, st, has_video(images), dm)
        ts = chat.must(
            chat.post(
                dm,
                st['thread'],
                'Post or discard this draft',
                md=head_md,
                note=foot,
                buttons=choices,
                broadcast=bool(st['revision']),
                note_below=True,
                previews=True,
            ),
            'the draft buttons',
        )
        st.update({'revision': rev, 'buttons': ts, 'mtime': mtime})
        log('draft preview', key, 'revision', rev)
        save()


def tick_due() -> None:
    """tick(), but not for 5 minutes after one failed (state['_drafts_retry'])."""
    if time.time() < state.get('_drafts_retry', 0):
        return
    try:
        tick()
    except Exception:
        state['_drafts_retry'] = time.time() + 300
        raise


def for_thread(ch: str, tts: str) -> tuple[str | None, Draft | None]:
    for key, st in state['drafts'].items():
        if st['dm'] == ch and st['thread'] == tts:
            return key, st
    return None, None


def _draft_has_video(key: str) -> bool:
    d = os.path.join(DRAFTS, key)
    try:
        with open(os.path.join(d, 'ready.json')) as f:
            return has_video(_files(d, json.load(f))[1])
    except OSError, ValueError:
        return False


def revise(key: str, st: Draft, text: str, ts: str) -> bool:
    """Owner feedback on a draft (their message `ts`) -> a T3 chat that rewrites the draft files; False if none
    started."""
    if DRAFT.is_(st.get('status'), 'discarded'):
        chat.post(st['dm'], st['thread'], 'Discarded', note='This draft was discarded, so there is nothing to change.')
        return False
    chat.react(st['dm'], ts, 'eyes')
    tid, err = t3.start_thread(
        projects.route('draft')['project'],
        f'Revise product update {key}',
        prompts.revise_draft(
            AGENT_DRAFTS, key, chat.name(OWNER), chat.readable(text), st['revision'] + 1, _draft_has_video(key)
        ),
    )
    chat.react(st['dm'], ts, 'eyes', remove=True)
    if tid:
        chat.react(st['dm'], ts, 'pencil2')
        if DRAFT.is_(st.get('status'), 'posted'):  # a pending or previewed draft just gets its next revision
            st['status'] = DRAFT.to(st.get('status'), 'revising')
        save()
        return True
    chat.post(st['dm'], st['thread'], f":warning: Couldn't start the revision: {err}")
    return False


def change(key: str, text: str) -> bool:
    """The owner's change from the hub to draft `key` waiting on them: said in its thread, then revised; its buttons
    come off until the next revision brings new ones. False if it was no longer waiting."""
    with lock:
        st = waiting().get(key)
        if not st:
            return False
        ts = chat.must(
            chat.post(
                st['dm'], st['thread'], f'Change: {text}', md=':pencil2: **Change from the hub**\n' + quote(text)
            ),
            'the change',
        )
        if not revise(key, st, text, ts):
            raise RuntimeError("couldn't start the revision")
        chat.update(
            st['dm'], str(st['buttons']), 'Being changed', note=f':pencil2: Revision {st["revision"]}: changed by you.'
        )
        st['buttons'] = None
        save()
        return True


def waiting() -> dict[str, Draft]:
    """The drafts waiting for the owner's Post / Discard (or Update / Keep), by key."""
    with lock:
        return {
            k: st
            for k, st in state['drafts'].items()
            if st.get('buttons') and DRAFT.is_(st.get('status'), 'pending', 'editing')
        }


def finish(key: str, posting: bool) -> None:
    """The owner's Post / Discard (or Update / Keep) on draft `key`, from its buttons or the hub; a draft no longer
    waiting decides nothing."""
    with lock:
        st = waiting().get(key)
        if not st:
            return
        btn = str(st['buttons'])
        channel = publish_channel()
        if DRAFT.is_(st.get('status'), 'editing'):
            _finish_edit(st, key, btn, posting)
            return
        if posting and not channel:
            chat.post(
                st['dm'], st['thread'], ':warning: No product updates channel yet: set one on the hub, then tap again.'
            )
            return
        if posting:
            d = os.path.join(DRAFTS, key)
            with open(os.path.join(d, 'ready.json')) as f:
                text_md, images = _files(d, json.load(f))
            try:
                st['posted'] = _send(channel, text_md, images)
            except Exception as e:
                chat.post(
                    st['dm'],
                    st['thread'],
                    f':warning: Posting failed: {str(e)[:300]}. Is {NAME} in {chat.channel_ref(channel)}?',
                )
                return
            st['status'] = DRAFT.to(st.get('status'), 'posted')
            chat.update(
                st['dm'],
                btn,
                'Posted',
                note=f':white_check_mark: Posted to {chat.channel_ref(channel)} (revision {st["revision"]}).',
            )
        else:
            st['status'] = DRAFT.to(st.get('status'), 'discarded')
            chat.update(
                st['dm'],
                btn,
                'Discarded',
                note=f':wastebasket: Discarded (revision {st["revision"]}). Nothing was posted.',
            )
        log('draft', key, st['status'])
        where = '#' + (chat.channel_name(channel) or channel)
        COMP.event(
            'sent' if posting else 'skipped',
            'Product update ' + (f'posted to {where}' if posting else 'discarded'),
            to=where if posting else None,
            detail=f'revision {st["revision"]}',
        )
        save()


def _finish_edit(st: Draft, key: str, btn: str, updating: bool) -> None:
    if not updating:
        st['status'] = DRAFT.to(st.get('status'), 'posted')
        chat.update(st['dm'], btn, 'Kept', note=f':no_entry_sign: Kept the post as it was (revision {st["revision"]}).')
        save()
        return
    text_md = text_of(os.path.join(DRAFTS, key))
    try:
        channel = _edit(st, text_md)
    except Exception as e:  # still editing: the owner can tap again
        chat.post(st['dm'], st['thread'], 'Edit failed', note=f':warning: Updating the post failed: {str(e)[:300]}')
        return
    st['status'] = DRAFT.to(st.get('status'), 'posted')
    chat.update(
        st['dm'],
        btn,
        'Updated',
        note=f':pencil2: Updated the post in {chat.channel_ref(channel)} (revision {st["revision"]}).',
    )
    log('draft', key, 'edited')
    where = '#' + (chat.channel_name(channel) or channel)
    COMP.event('sent', f'Product update edited in {where}', to=where, detail=f'revision {st["revision"]}')
    save()


chat.on_action('draft_post', buttons.owner_only(lambda a: finish(a['value'], True)))
chat.on_action('draft_discard', buttons.owner_only(lambda a: finish(a['value'], False)))
