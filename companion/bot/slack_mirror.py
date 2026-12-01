"""The mirror's copies on Slack (mirror.py, Slack-only: imported only when chat.slack_module() is set): each copy shows
the message exactly, its own blocks (rich text keeps every bit of formatting), attachments and files, under a head line
with the author's picture, where it was said (a link to it) and when. Everything here reads the Slack message itself
(ThreadMessage['native'])."""

import hashlib
import json
import re
from typing import Literal, cast

from . import slack
from .config import NAME, log
from .fsm import ATTACHMENT
from .shapes import Attachment, Json, Task
from .text import first_sentence
from .when import say

SKIPPED = ('channel_join', 'channel_leave', 'group_join', 'group_leave')  # Slack's notices, not anyone's words
ACTING = ('actions', 'input')  # buttons and inputs belong to the original: a copy can't act for it
MAX_BLOCKS = 50
MENTION = re.compile(r'<@([A-Z][A-Z0-9_]*)(?:\|[^>]*)?>')
SPECIAL = re.compile(r'<!(here|channel|everyone)(?:\|[^>]*)?>')
GROUP = re.compile(r'<!subteam\^[A-Z0-9]+(?:\|([^>]*))?>')


def skipped(msg: Json) -> bool:
    return msg.get('subtype') in SKIPPED


def _link(task: Task, ts: str) -> str:
    """The message's own link: a reply's opens its thread."""
    url = slack.link(task['channel'], ts)
    return f'{url}?thread_ts={task["thread_ts"]}&cid={task["channel"]}' if url and ts != task['thread_ts'] else url


def sig(msg: Json) -> str:
    """What the message says, as its copy shows it: text, blocks, attachments (not link previews, which Slack adds
    later) and files. A change is an edit."""
    notes = [a.get('text') or a.get('fallback') for a in msg.get('attachments') or [] if not a.get('from_url')]
    said = [msg.get('text'), msg.get('blocks'), notes, [f.get('id') for f in msg.get('files') or []]]
    return hashlib.sha1(json.dumps(said, sort_keys=True, default=str).encode()).hexdigest()[:16]


def who(msg: Json) -> tuple[str, str]:
    """(name, avatar URL or '') of whoever wrote the message: a person, the companion, or another app."""
    user = msg.get('user')
    profile = msg.get('bot_profile') or {}
    icon = (profile.get('icons') or {}).get('image_48', '')
    if user and user == slack.bot_user():
        return NAME, icon
    if user and not msg.get('bot_id'):
        return slack.name(user), slack.avatar(user)
    return profile.get('name') or msg.get('username') or 'An app', icon


def _esc(text: str) -> str:
    return text.replace('&', '&amp;').replace('<', '&lt;').replace('>', '&gt;')


def head(task: Task, there: str, msg: Json, mark: str = '') -> Json:
    """The copy's first line: avatar, who, where (a link to the message itself), when, and an edit or deletion."""
    name, avatar = who(msg)
    at = int(float(msg['ts']))
    when = f'<!date^{at}^{{date_short_pretty}} at {{time}}|{say(at, "stamp")}>'
    link = _link(task, msg['ts'])
    line = f'*{_esc(name)}*  ·  ' + (f'<{link}|{there}>' if link else there) + f'  ·  {when}'
    elements: list[Json] = [{'type': 'image', 'image_url': avatar, 'alt_text': name}] if avatar else []
    elements.append({'type': 'mrkdwn', 'text': line + (f'  ·  _{mark}_' if mark else '')})
    return {'type': 'context', 'elements': elements}


def _plain(text: str) -> str:
    """Mentions as names: a copy notifies no one, so @-mentions become plain @Name text."""
    text = MENTION.sub(lambda m: '@' + slack.name(m.group(1)), text)
    text = SPECIAL.sub(r'@\1', text)
    return GROUP.sub(lambda m: m.group(1) or '@group', text)


def _quiet(node: object) -> object:
    """Blocks as they are, mentions made plain (rich text's user, usergroup and broadcast elements too)."""
    if isinstance(node, list):
        return [_quiet(n) for n in node]
    if not isinstance(node, dict):
        return node
    kind = node.get('type')
    if kind == 'user' and 'user_id' in node:
        return {'type': 'text', 'text': '@' + slack.name(node['user_id']), 'style': {'bold': True}}
    if kind == 'usergroup':
        return {'type': 'text', 'text': '@group', 'style': {'bold': True}}
    if kind == 'broadcast':
        return {'type': 'text', 'text': '@' + str(node.get('range') or 'here'), 'style': {'bold': True}}
    return {k: _plain(v) if k == 'text' and isinstance(v, str) else _quiet(v) for k, v in node.items()}


def _sections(text: str) -> list[Json]:
    return [
        {'type': 'section', 'text': {'type': 'mrkdwn', 'text': text[i : i + 3000]}} for i in range(0, len(text), 3000)
    ]


def body(msg: Json) -> list[Json]:
    """The message's content exactly: its own blocks (rich text keeps every bit of formatting), else its text; then
    what its attachments say (not link previews)."""
    out: list[Json] = [b for b in msg.get('blocks') or [] if b.get('type') not in ACTING]
    if not out and msg.get('text'):
        out = _sections(msg['text'])
    for a in msg.get('attachments') or []:
        said = '' if a.get('from_url') else a.get('text') or a.get('fallback') or ''
        if said:
            out += _sections('\n'.join(f'>{line}' for line in said.splitlines()))
    quiet = _quiet(out)
    assert isinstance(quiet, list)
    return quiet[: MAX_BLOCKS - 2]


def _styled(text: str, style: Json) -> str:
    """One run of rich text with its style as Markdown; spaces stay outside the markers (Markdown needs that)."""
    if not text.strip():
        return text
    lead, core, trail = text[: len(text) - len(text.lstrip())], text.strip(), text[len(text.rstrip()) :]
    if style.get('code'):
        return f'{lead}`{core}`{trail}'
    for key, mark in (('bold', '**'), ('italic', '_'), ('strike', '~~')):
        if style.get(key):
            core = f'{mark}{core}{mark}'
    return lead + core + trail


def _inline(elements: list[Json]) -> str:
    """A rich text section's runs as Markdown: text, links, mentions, channels, emoji."""
    out = []
    for e in elements:
        kind, style = e.get('type'), e.get('style') or {}
        if kind == 'text':
            out.append(_styled(e.get('text') or '', style))
        elif kind == 'link':
            url = e.get('url') or ''
            out.append(f'[{_styled(e["text"], style)}]({url})' if e.get('text') else url)
        elif kind == 'user':
            out.append('@' + slack.name(e.get('user_id') or ''))
        elif kind == 'channel':
            out.append('#' + (slack.channel_name(e.get('channel_id') or '') or e.get('channel_id') or ''))
        elif kind == 'emoji':
            out.append(f':{e.get("name")}:')
        elif kind == 'broadcast':
            out.append('@' + str(e.get('range') or 'here'))
        elif kind in ('date', 'usergroup'):
            out.append(str(e.get('fallback') or e.get('usergroup_id') or ''))
    return ''.join(out)


def rich_markdown(block: Json) -> str:
    """A rich_text block (how Slack stores what people and apps write: paragraphs, lists, quotes, code) as Markdown."""
    parts = []
    for el in block.get('elements') or []:
        kind = el.get('type')
        if kind == 'rich_text_section':
            parts.append(_inline(el.get('elements') or []).strip('\n'))
        elif kind == 'rich_text_list':
            pad, start = '  ' * int(el.get('indent') or 0), int(el.get('offset') or 0)
            items = [
                pad
                + ('- ' if el.get('style') != 'ordered' else f'{start + i + 1}. ')
                + _inline(item.get('elements') or [])
                for i, item in enumerate(el.get('elements') or [])
            ]
            parts.append('\n'.join(items))
        elif kind == 'rich_text_preformatted':
            parts.append(
                '```\n' + ''.join(e.get('text') or e.get('url') or '' for e in el.get('elements') or []) + '\n```'
            )
        elif kind == 'rich_text_quote':
            parts.append('\n'.join('> ' + line for line in _inline(el.get('elements') or []).split('\n')))
    return '\n\n'.join(p for p in parts if p)


def _words(s: str) -> str:
    """Only the words, lowercased, to compare two texts that differ in emoji, marks and punctuation."""
    return ' '.join(re.findall(r'\w+', re.sub(r':[\w+-]+:', ' ', s.lower())))


def content(msg: Json) -> tuple[str, Literal['markdown', 'slack']]:
    """The message's whole text for the hub, in the markup it was written in: an app's Markdown blocks as Markdown;
    section text, a person's message and grey notes in Slack's markup. Its `text` field is only the notification
    preview of a long message, so the blocks come first (rich text, how Slack stores what people and apps write, as
    Markdown). Mentions read as @Name; links keep their markup."""
    blocks = [b for b in msg.get('blocks') or [] if b.get('type') not in ACTING]
    md = [
        b.get('text') or '' if b.get('type') == 'markdown' else rich_markdown(b)
        for b in blocks
        if b.get('type') in ('markdown', 'rich_text')
    ]
    sections = [(b.get('text') or {}).get('text') or '' for b in blocks if b.get('type') == 'section']
    notes = [
        e.get('text') or ''
        for b in blocks
        if b.get('type') == 'context'
        for e in b.get('elements') or []
        if e.get('type') in ('mrkdwn', 'plain_text')
    ]
    if md:
        text, markup = '\n\n'.join(md), 'markdown'
    else:
        text, markup = '\n\n'.join(sections) or msg.get('text') or '', 'slack'
    # a status line and its grey note often say the same thing ("🌱 Picked this up…" / "Picked this up · worked
    # 16 min"): keep the fuller one only
    if any(_words(n).startswith(_words(text)) for n in notes if _words(text)):
        text = ''
    notes = [n for n in notes if not _words(text).startswith(_words(n))]
    if notes:
        text += '\n\n' + ' · '.join(f'_{n}_' for n in notes)
    for a in msg.get('attachments') or []:
        said = '' if a.get('from_url') else a.get('text') or a.get('fallback') or ''
        if said:
            text += '\n\n' + '\n'.join(f'> {line}' for line in said.splitlines())
    text = re.sub(r'<@([A-Z0-9]+)>', lambda m: '@' + slack.name(m.group(1)), text)
    return text.strip(), cast(Literal['markdown', 'slack'], markup)


def plain_body(msg: Json) -> list[Json]:
    """The words alone, for when Slack refuses the blocks."""
    return _sections(_plain(msg.get('text') or '')) if msg.get('text') else []


def summary(text: str, msg: Json) -> str:
    """Notification text: 'Salah: the first sentence'."""
    words = first_sentence(slack.readable(_plain(msg.get('text') or '')), 150)
    n = len(msg.get('files') or [])
    return f'{text}: {words}' if words else f'{text} sent {n} file{"s" if n != 1 else ""}' if n else text


def _files_line(files: list[Attachment]) -> list[Json]:
    """A line naming the files that didn't come through, and why."""
    missed = [a for a in files if not ATTACHMENT.is_(a['state'], 'sent', 'ready')]
    if not missed:
        return []
    said = ' · '.join(f'{a["name"]} {a["state"]}' + (f' ({a["note"]})' if a['note'] else '') for a in missed)
    return [{'type': 'context', 'elements': [{'type': 'mrkdwn', 'text': f':paperclip: _{_esc(said)}_'}]}]


def _mrkdwn(blocks: list[Json], plain: list[Json]) -> str:
    """The copy as one mrkdwn comment (an upload Slack won't take blocks for): its head line, then the words."""
    first = blocks[0]['elements'][-1]['text']
    return '\n'.join([first, *(b['text']['text'] for b in plain)])[:4000]


def post(here: tuple[str, str], text: str, blocks: list[Json], plain: list[Json], files: list[Attachment]) -> str:
    """Post a copy, files and all: its ts ('' when Slack doesn't say where an upload landed). Raises when Slack takes
    neither the blocks nor the plain words."""
    ready = [a for a in files if ATTACHMENT.is_(a['state'], 'ready')]
    uploads = [{'file': a['path'], 'filename': a['name']} for a in ready]
    client = slack.app.client
    for as_blocks in (True, False) if ready else ():
        try:
            if as_blocks:
                shown = json.dumps(blocks + _files_line(files))
                r = client.files_upload_v2(channel=here[0], thread_ts=here[1], file_uploads=uploads, blocks=shown)
            else:
                comment = _mrkdwn(blocks, plain)
                r = client.files_upload_v2(
                    channel=here[0], thread_ts=here[1], file_uploads=uploads, initial_comment=comment
                )
        except Exception as e:  # blocks refused: the words as a comment; refused again: the files are named failed
            log('mirror upload failed:', e)
            for a in [] if as_blocks else ready:
                a['state'], a['note'] = ATTACHMENT.to(a['state'], 'failed'), f"Slack didn't take it: {str(e)[:120]}"
            continue
        for a in ready:
            a['state'] = ATTACHMENT.to(a['state'], 'sent')
        return slack.landed(here[0], r)
    error: Exception | None = None
    for b in (blocks, blocks[:1] + plain):
        try:
            r = slack.app.client.chat_postMessage(
                channel=here[0],
                thread_ts=here[1],
                text=text[:3000],
                blocks=b + _files_line(files),
                unfurl_links=False,
                unfurl_media=False,
            )
            return str(r['ts'])
        except Exception as e:
            log('mirror copy refused:', e)
            error = e
    raise RuntimeError(str(error)[:200])


def update(here: tuple[str, str], ts: str, text: str, blocks: list[Json], plain: list[Json]) -> None:
    """Change a copy in place: its blocks, else (Slack refuses them, e.g. too long) its head and plain words, as post
    falls back. Raises with the last refusal."""
    error: Exception | None = None
    for b in (blocks, plain):
        try:
            slack.app.client.chat_update(channel=here[0], ts=ts, text=text[:3000], blocks=b)
            return
        except Exception as e:
            error = e
            if 'ratelimited' in str(e) or any(g in str(e) for g in ('message_not_found', 'cant_update_message')):
                break  # the plain words won't fare better
    raise RuntimeError(str(error)[:200])


def gone(here: tuple[str, str], copy: str, who_: str) -> None:
    """Say a copied message was deleted: on its copy, or below (raises when Slack refuses)."""
    line = f'*{_esc(who_)}* deleted this message'
    blocks = [{'type': 'context', 'elements': [{'type': 'mrkdwn', 'text': f':wastebasket: _{line}_'}]}]
    if copy:
        slack.app.client.chat_update(channel=here[0], ts=copy, text=f'{who_} deleted a message', blocks=blocks)
    else:
        slack.app.client.chat_postMessage(
            channel=here[0], thread_ts=here[1], text=f'{who_} deleted a message', blocks=blocks
        )
