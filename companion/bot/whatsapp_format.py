"""Text helpers for the WhatsApp transport, with no network or state: Markdown -> WhatsApp's own markup (*bold*,
_italic_, ~strike~, ``` blocks, `code`, > quotes), the signature every message starts with, and cutting an answer
into at most MESSAGES messages."""

import re

from .text import CODE_SPANS, emoji, split

LIMIT = 4000  # characters per message (WhatsApp takes more; long ones read badly on a phone)
MESSAGES = 3  # per answer; a longer one goes as a file
CAPTION = 1000  # a file's caption
_BOLD = '\x01'  # stands for WhatsApp's * while italics are converted


def signature(name: str) -> str:
    """What every message it sends starts with: who is writing from the owner's phone."""
    return f'*{name}:* '


def _link(m: re.Match[str]) -> str:
    """[label](url) -> 'label (url)': WhatsApp shows bare URLs only."""
    return m[2] if m[1] == m[2] else f'{m[1]} ({m[2]})'


def _inline(s: str) -> str:
    s = re.sub(r'\[([^\]\n]+)\]\(([^)\s]+)\)', _link, s)
    s = re.sub(r'\*\*(.+?)\*\*|__(.+?)__', lambda m: f'{_BOLD}{m.group(1) or m.group(2)}{_BOLD}', s)
    s = re.sub(r'~~(.+?)~~', r'~\1~', s)
    s = re.sub(r'(?<![\w*])\*(?![\s*])(.+?)(?<![\s*])\*(?![\w*])', r'_\1_', s)
    return s.replace(_BOLD, '*')


def _table(rows: list[str]) -> str:
    """A Markdown table as a monospace block (WhatsApp has no tables): its rule line dropped, cells padded."""
    cells = [[c.strip() for c in r.strip().strip('|').split('|')] for r in rows if not re.fullmatch(r'[\s|:-]+', r)]
    width = [max(len(r[i]) if i < len(r) else 0 for r in cells) for i in range(max(map(len, cells), default=0))]
    lines = ['  '.join(c.ljust(width[i]) for i, c in enumerate(r)).rstrip() for r in cells]
    return '```\n' + '\n'.join(lines) + '\n```'


def _blocks(text: str) -> str:
    out: list[str] = []
    table: list[str] = []
    for line in text.split('\n'):
        if line.lstrip().startswith('|'):
            table.append(line)
            continue
        if table:
            out.append(_table(table))
            table = []
        h = re.match(r'\s*#{1,6}\s+(.+)$', line)
        if h:
            out.append(f'*{_inline(h.group(1)).replace("*", "")}*')
            continue
        b = re.match(r'(\s*)[-*+]\s+(.*)$', line)
        out.append(f'{b.group(1)}- {_inline(b.group(2))}' if b else _inline(line))
    if table:
        out.append(_table(table))
    return '\n'.join(out)


def render(md: str | None, note: str | None = None) -> str:
    """Markdown (with Slack-style emoji shortcodes) -> WhatsApp markup; a note is its last line, in italics."""
    out = []
    for i, part in enumerate(CODE_SPANS.split(emoji(md or ''))):
        if i % 2 == 0:
            out.append(_blocks(part))
        elif part.startswith('```'):
            out.append('```' + re.sub(r'^[\w+-]*\n', '\n', part[3:-3]).rstrip('\n') + '\n```')
        else:
            out.append(part)
    body = ''.join(out).strip()
    line = _inline(emoji(note or '')).strip().strip('_')
    return f'{body}\n\n_{line}_'.strip() if line else body


def pieces(text: str) -> list[str]:
    """The messages a text goes out as: at most MESSAGES of LIMIT characters ([] when it needs more: send a file)."""
    parts = split(text, LIMIT) if text else []
    return parts if len(parts) <= MESSAGES else []


def caption(text: str) -> str | None:
    """A file's caption, or None when it is too long for one (it then goes as a message before the files)."""
    return text if len(text) <= CAPTION else None
