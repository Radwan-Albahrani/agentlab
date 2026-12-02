"""Small text helpers with no Slack or T3 access (times for people: when.py); emoji shortcodes and splitting long text
for the transports that render Markdown themselves (Telegram, WhatsApp)."""

import re
from collections.abc import Container

# Slack-style shortcodes the shared code writes -> Unicode. Anything not listed is dropped.
EMOJI = {
    'warning': '⚠️',
    'white_check_mark': '✅',
    'heavy_check_mark': '✔️',
    'x': '❌',
    'black_square_for_stop': '⏹️',
    'bar_chart': '📊',
    'seedling': '🌱',
    'no_entry_sign': '🚫',
    'no_entry': '⛔',
    'mag': '🔍',
    'hourglass_flowing_sand': '⏳',
    'hourglass': '⌛',
    'raised_hand': '✋',
    'outbox_tray': '📤',
    'inbox_tray': '📥',
    'pencil2': '✏️',
    'eyes': '👀',
    'double_vertical_bar': '⏸️',
    'trophy': '🏆',
    'octagonal_sign': '🛑',
    'link': '🔗',
    'jigsaw': '🧩',
    'checkered_flag': '🏁',
    'wastebasket': '🗑️',
    'question': '❓',
    'grey_question': '❔',
    'point_up': '☝️',
    'package': '📦',
    'newspaper': '📰',
    'key': '🔑',
    'handshake': '🤝',
    'bulb': '💡',
    'ballot_box_with_ballot': '🗳️',
    'arrows_counterclockwise': '🔄',
    'rocket': '🚀',
    'tada': '🎉',
    'fire': '🔥',
    'thumbsup': '👍',
    '+1': '👍',
    'thumbsdown': '👎',
    '-1': '👎',
    'pray': '🙏',
    'bug': '🐛',
    'memo': '📝',
    'clipboard': '📋',
    'lock': '🔒',
    'unlock': '🔓',
    'speech_balloon': '💬',
    'camera': '📷',
    'tv': '📺',
    'bell': '🔔',
    'zap': '⚡',
    'robot_face': '🤖',
    'thinking_face': '🤔',
    'wave': '👋',
    'heart': '❤️',
    'hammer_and_wrench': '🛠️',
    'wrench': '🔧',
    'sparkles': '✨',
    'star': '⭐',
    'calendar': '📅',
    'clock3': '🕒',
    'books': '📚',
    'paperclip': '📎',
    'leftwards_arrow_with_hook': '↩️',
}

_SHORTCODE = re.compile(r'(?<![\w:]):([a-z+\-][a-z_0-9+-]*):(?![\w:])( ?)')
CODE_SPANS = re.compile(r'(```.*?```|`[^`\n]*`)', re.S)  # split() by it: odd parts are code spans and fences


def first_sentence(text: str | None, limit: int = 180) -> str:
    t = re.sub(r'\s+', ' ', re.sub(r'[*_`#>]', '', text or '')).strip()
    m = re.match(r'(.+?[.!?])(\s|$)', t)
    t = m.group(1) if m else t
    return t if len(t) <= limit else t[: limit - 1].rsplit(' ', 1)[0] + '…'


def mins(sec: float) -> str:
    return f'{sec / 60:.0f} min' if sec >= 90 else f'{max(sec, 1):.0f} s'


def quote(text: object) -> str:
    return '> ' + '\n> '.join(str(text).splitlines())


def no_emoji(text: str | None) -> str:
    """':seedling: thinking' -> 'thinking'."""
    return re.sub(r':[a-z0-9_+-]+:\s*', '', text or '')


def emoji(text: str | None) -> str:
    """':white_check_mark: Done' -> '✅ Done'; unknown shortcodes are dropped. Code spans are left alone."""
    parts = CODE_SPANS.split(text or '')
    for i in range(0, len(parts), 2):
        parts[i] = _SHORTCODE.sub(lambda m: (EMOJI[m.group(1)] + m.group(2)) if m.group(1) in EMOJI else '', parts[i])
    return ''.join(parts)


def split(text: str, limit: int) -> list[str]:
    """Cut text into pieces of at most `limit` characters at line breaks, closing and reopening code fences."""
    if len(text) <= limit:
        return [text]
    room = limit - 8  # for a closing fence
    lines = []
    for raw in text.split('\n'):
        line = raw
        while len(line) > room:
            lines.append(line[:room])
            line = line[room:]
        lines.append(line)
    chunks: list[str] = []
    cur: list[str] = []
    size = 0
    fence: str | None = None
    for line in lines:
        if cur and size + len(line) + 1 > room:
            chunks.append('\n'.join(cur) + ('\n```' if fence else ''))
            cur = [fence] if fence else []
            size = len(fence) + 1 if fence else 0
        cur.append(line)
        size += len(line) + 1
        if line.lstrip().startswith('```'):
            fence = None if fence else line.strip()
    if cur:
        chunks.append('\n'.join(cur))
    return [c.strip('\n') for c in chunks if c.strip()]


def without_mention(text: str | None, addressed: Container[str]) -> str:
    """Drop a leading @-mention of the companion (an id in `addressed`); any other mention is part of the ask."""
    m = re.match(r'\s*<@([A-Z0-9]+)>\s*', text or '')
    return (text or '')[m.end() :] if m and m.group(1) in addressed else text or ''


def to_slack(md: str | None, limit: int = 3500) -> str:
    """Agent markdown -> Slack mrkdwn."""
    t = md or ''
    t = re.sub(r'\[([^\]]+)\]\((https?://[^)]+)\)', r'<\2|\1>', t)
    t = re.sub(r'^#{1,6}\s*(.+)$', r'*\1*', t, flags=re.M)
    t = re.sub(r'\*\*(.+?)\*\*', r'*\1*', t)
    t = re.sub(r'^(\s*)[-*]\s+', r'\1• ', t, flags=re.M)
    return t if len(t) <= limit else t[:limit].rsplit('\n', 1)[0] + '\n…_(the rest is in the T3 chat)_'
