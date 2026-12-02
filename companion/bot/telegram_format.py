"""Text helpers for the Telegram transport, with no network or state: rich Markdown, the HTML fallback (Bot API
`parse_mode=HTML`) and cutting long text (emoji shortcodes and splitting: text.py)."""

import html
import re

from .text import CODE_SPANS, emoji


def escape_md(text: str | None) -> str:
    """Plain text -> rich Markdown that shows it verbatim (`<`, `&` and `>` are left for safe_md, which runs on all of
    it and turns them into entities: a backslash before `>` would show up next to the entity)."""
    return re.sub(r'([\\`*_\[\]~|$#])', r'\\\1', text or '')


_FENCE = re.compile(r' {0,3}(`{3,}|~{3,})(.*)$')


def _close_fence(line: str, fence: str) -> bool:
    m = re.fullmatch(r' {0,3}(`{3,}|~{3,})[ \t]*', line)
    return m is not None and m.group(1)[0] == fence[0] and len(m.group(1)) >= len(fence)


def _inline_safe(line: str) -> str:
    """One Markdown line with `<`, `&` (and a `>` that is not a quote marker) turned into entities, code spans kept."""
    out, i, n, lead = [], 0, len(line), True
    while i < n:
        c = line[i]
        if c == '\\' and i + 1 < n:
            nxt = line[i + 1]
            out.append({'<': '&lt;', '&': '&amp;'}.get(nxt) or c + nxt)  # `\<` shows `<` either way
            i += 2
            lead = lead and nxt.isspace()
            continue
        if c == '`':
            j = i
            while j < n and line[j] == '`':
                j += 1
            run, k = line[i:j], j
            end = -1
            while k < n:  # the next run of exactly as many backticks closes the span
                if line[k] == '`':
                    e = k
                    while e < n and line[e] == '`':
                        e += 1
                    if e - k == j - i:
                        end = e
                        break
                    k = e
                else:
                    k += 1
            out.append(line[i:end] if end > 0 else run)
            i = end if end > 0 else j
            lead = False
            continue
        if c == '<':
            out.append('&lt;')
        elif c == '&':
            out.append('&amp;')
        elif c == '>' and not lead:
            out.append('&gt;')
        else:
            out.append(c)
        if lead and c not in ' \t>':
            lead = False
        i += 1
    return ''.join(out)


def safe_md(md: str | None) -> str:
    """Untrusted text -> rich Markdown that cannot carry HTML. Telegram's rich Markdown "can contain arbitrary HTML"
    (<tg-button>, <a>, <img>...), so every `<` and `&` outside code spans and closed code fences (literal, as in GitHub
    Markdown) becomes an entity, and so does a `>` that is not a quote marker. Fences stay as they are; their info
    string is cut to a language name."""
    lines, out, fence = (md or '').split('\n'), [], None
    for idx, line in enumerate(lines):
        if fence:
            out.append(line)
            if _close_fence(line, fence):
                fence = None
            continue
        m = _FENCE.match(line)
        if m and not (m.group(1)[0] == '`' and '`' in m.group(2)):
            ahead = lines[idx + 1 :]
            if any(_close_fence(x, m.group(1)) for x in ahead):
                fence = m.group(1)
                out.append(line[: m.start(2)] + re.sub(r'[^\w+#.-]', '', m.group(2)))
                continue
        out.append(_inline_safe(line))
    return '\n'.join(out)


def truncate(text: str, limit: int) -> str:
    if len(text) <= limit:
        return text
    return text[: limit - 40].rsplit('\n', 1)[0] + '\n\n…'


# --- HTML ---------------------------------------------------------------------------------------------------------


def inline_html(s: str | None) -> str:
    """Inline Markdown (links, bold, italic, strike) -> Telegram HTML; everything else is escaped."""
    s = html.escape(s or '', quote=False)
    stash = []

    def link(m: re.Match[str]) -> str:
        stash.append(f'<a href="{m.group(2).replace(chr(34), "%22")}">{m.group(1)}</a>')
        return f'\x00{len(stash) - 1}\x00'

    s = re.sub(r'\[([^\]\n]+)\]\(([^)\s]+)\)', link, s)
    s = re.sub(r'\*\*(.+?)\*\*|__(.+?)__', lambda m: f'<b>{m.group(1) or m.group(2)}</b>', s)
    s = re.sub(r'~~(.+?)~~', r'<s>\1</s>', s)
    s = re.sub(r'(?<![\w*])\*(?![\s*])(.+?)(?<![\s*])\*(?![\w*])', r'<i>\1</i>', s)
    s = re.sub(r'(?<![\w_])_(?![\s_])(.+?)(?<![\s_])_(?![\w_])', r'<i>\1</i>', s)
    return re.sub(r'\x00(\d+)\x00', lambda m: stash[int(m.group(1))], s)


def _blocks(text: str) -> str:
    out: list[str] = []
    quote: list[str] = []

    def flush() -> None:
        if quote:
            out.append('<blockquote>' + '\n'.join(inline_html(q) for q in quote) + '</blockquote>')
            quote.clear()

    for line in text.split('\n'):
        q = re.match(r'\s*>\s?(.*)$', line)
        if q:
            quote.append(q.group(1))
            continue
        flush()
        h = re.match(r'#{1,6}\s+(.+)$', line)
        if h:
            out.append(f'<b>{inline_html(h.group(1))}</b>')
            continue
        b = re.match(r'(\s*)[-*+]\s+(.*)$', line)
        out.append(f'{b.group(1)}• {inline_html(b.group(2))}' if b else inline_html(line))
    flush()
    return '\n'.join(out)


def to_html(md: str | None) -> str:
    """Markdown -> the HTML subset sendMessage/editMessageText accept (parse_mode=HTML)."""
    out = []
    for i, part in enumerate(CODE_SPANS.split(md or '')):
        if i % 2 == 0:
            out.append(_blocks(part))
        elif part.startswith('```'):
            body = re.sub(r'^[\w+-]*\n', '', part[3:-3])
            out.append(f'<pre>{html.escape(body.strip(chr(10)), quote=False)}</pre>')
        else:
            out.append(f'<code>{html.escape(part[1:-1], quote=False)}</code>')
    return ''.join(out)


def footer(note: str) -> str:
    """The grey line of a rich message."""
    return f'<footer>{inline_html(emoji(note))}</footer>'
