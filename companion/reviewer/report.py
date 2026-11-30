"""review.json -> GitHub review; findings outside the PR side of a diff hunk go in the body (GitHub refuses them inline)."""

import functools
import re
from collections.abc import Iterable, Mapping, Sequence
from typing import Any, Literal, NotRequired, TypedDict

HUNK = re.compile(r'^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@', re.M)
MAX_FINDINGS = 50
Severity = Literal['blocking', 'non-blocking']


class Finding(TypedDict):
    """One normalised finding of review.json (clean)."""

    title: str
    severity: Severity
    lane: str
    path: str
    line: int | None
    start_line: int | None
    body: str
    suggestion: str | None


class Inline(TypedDict):
    """An inline review comment as GitHub takes it."""

    path: str
    line: int
    side: str
    body: str
    start_line: NotRequired[int]
    start_side: NotRequired[str]


def hunks(patch: str | None) -> list[tuple[int, int]]:
    """[(first, last)] PR-side line ranges of a file's diff hunks."""
    return [(int(s), int(s) + int(n if n is not None else 1) - 1) for s, n in HUNK.findall(patch or '')]


def excerpt(patch: str, line: int | None, start: int | None = None, around: int = 3, most: int = 16) -> str:
    """The diff lines a comment sits on, with `around` lines either side (the PR side's numbering), for the hub."""
    if not patch or not line:
        return ''
    lo, hi, new, out = (start or line) - around, line + around, 0, []
    for row in patch.splitlines():
        if m := HUNK.match(row):
            new = int(m[1])
            continue
        if row.startswith('-'):
            if lo <= new <= hi:
                out.append(row)
            continue
        if lo <= new <= hi:
            out.append(row)
        new += 1
    return '\n'.join(out[:most])


def placeable(files: Iterable[Mapping[str, str]], path: str, line: int, start: int | None = None) -> bool:
    ranges = hunks(next((f['patch'] for f in files if f['path'] == path), ''))
    lo = start or line
    return any(a <= lo <= line <= b for a, b in ranges)


def header(f: Finding) -> str:
    mark = '`🔴 blocking`' if f['severity'] == 'blocking' else '`🟠 non-blocking`'
    return f'**{f["title"]}** | {mark} | `§ {f["lane"]}`'


def clean(raw: Any) -> list[Finding]:
    """Normalised findings from review.json; malformed ones dropped."""
    out: list[Finding] = []
    for f in (raw or [])[:MAX_FINDINGS]:
        if not isinstance(f, dict) or not str(f.get('title') or '').strip() or not str(f.get('body') or '').strip():
            continue
        line, start = _int(f.get('line')), _int(f.get('start_line'))
        out.append(
            {
                'title': str(f['title']).strip()[:150],
                'severity': 'blocking' if f.get('severity') == 'blocking' else 'non-blocking',
                'lane': re.sub(r'[^\w -]', '', str(f.get('lane') or 'correctness'))[:30] or 'correctness',
                'path': str(f.get('path') or '').strip().lstrip('/'),
                'line': line,
                'start_line': start if start and line and start < line else None,
                'body': str(f['body']).strip()[:4000],
                'suggestion': f.get('suggestion') if isinstance(f.get('suggestion'), str) else None,
            }
        )
    out.sort(key=lambda f: f['severity'] != 'blocking')
    return out


def _int(v: Any) -> int | None:
    try:
        return int(v) if v not in (None, '') and int(v) > 0 else None
    except (TypeError, ValueError):
        return None


def permalink(repo: str, head: str, f: Finding) -> str:
    lines = f'#L{f["start_line"]}-L{f["line"]}' if f['start_line'] else f'#L{f["line"]}' if f['line'] else ''
    return f'https://github.com/{repo}/blob/{head}/{f["path"]}{lines}'


def build(
    findings: Iterable[Finding], files: Iterable[Mapping[str, str]], repo: str, head: str, extra: str = ''
) -> tuple[str, list[Inline]]:
    """(review body, inline comments) for a review of `head`."""
    inline: list[Inline] = []
    rest: list[str] = []
    for f in findings:
        text = header(f) + '\n\n' + f['body']
        if f['path'] and f['line'] and placeable(files, f['path'], f['line'], f['start_line']):
            if f['suggestion'] is not None:
                text += '\n\n```suggestion\n' + f['suggestion'].rstrip('\n') + '\n```'
            c: Inline = {'path': f['path'], 'line': f['line'], 'side': 'RIGHT', 'body': text}
            if f['start_line']:
                c.update({'start_line': f['start_line'], 'start_side': 'RIGHT'})
            inline.append(c)
        else:
            rest.append(text + (f'\n\n{permalink(repo, head, f)}' if f['path'] else ''))
    body = '\n\n---\n\n'.join(rest)
    return '\n\n'.join(x for x in (body, extra) if x), inline


def _mention(name: str) -> re.Pattern[str]:
    """A local screenshot reference: ![alt](/tmp/name.png), `/tmp/name.png`, or <img src="name.png" ...>."""
    n = re.escape(name)
    return re.compile(
        r'!\[(?P<alt>[^\]]*)\]\((?:[^)\s:]*/)?' + n + r'\)'
        r'|`(?:[^`\s]*/)?' + n + '`'
        r'|(?P<tag><img\b[^>]*?\bsrc=")(?:[^"\s:]*/)?' + n + r'(?P<rest>"[^>]*>)'
    )


def mentions(text: str, name: str) -> bool:
    return bool(_mention(name).search(text))


def qa_body(text: str, urls: Mapping[str, str], missing: Iterable[str] = ()) -> str:
    """The QA report with local screenshots replaced by their uploaded urls ({file name: url}), or marked not attached."""
    for name, url in urls.items():
        text = _mention(name).sub(functools.partial(_linked, name=name, url=url), text)
    for name in missing:
        text = _mention(name).sub(f'_(screenshot not attached: {name})_', text)
    return text


def _linked(m: re.Match[str], name: str, url: str) -> str:
    if m.group('tag'):
        return f'{m.group("tag")}{url}{m.group("rest")}'
    return f'![{m.group("alt") or _alt(name)}]({url})'


def _alt(name: str) -> str:
    return re.sub(r'[-_]+', ' ', name.rsplit('.', 1)[0])


def closing(findings: Sequence[Finding], limitation: str, verdict: Any, qa_url: str) -> str:
    """What follows the findings in the review body."""
    lines: list[str] = []
    if not findings and limitation:
        lines.append('**No problems found in what was checked, but part of this PR was not checked.**')
    if limitation:
        lines.append(f'**Not checked:** {limitation}')
    if qa_url:
        lines.append(f'**QA:** {QA_WORDS.get(verdict, "report")} · [full report]({qa_url})')
    return '\n\n'.join(lines)


def severity_of(comment: str) -> Severity:
    """A finding comment's severity, from its header(); a comment without one counts as blocking."""
    return 'non-blocking' if '`🟠 non-blocking`' in comment.split('\n', 1)[0] else 'blocking'


def summary(findings: Sequence[Finding], qa: Mapping[str, Any] | None, standing: Sequence[Severity] = ()) -> str:
    """'2 findings (1 blocking) · 1 earlier finding still open · QA verified' style line; standing: the severities of
    earlier findings this review left open."""
    n = len(findings)
    blocking = sum(f['severity'] == 'blocking' for f in findings)
    out = (
        f'no {"new " if standing else ""}findings'
        if not n
        else f'{n} {"new " if standing else ""}finding{"s" if n != 1 else ""}'
        + (f' ({blocking} blocking)' if blocking else '')
    )
    if standing:
        held, s = sum(x == 'blocking' for x in standing), 's' if len(standing) != 1 else ''
        kind = 'blocking ' if held == len(standing) else ''
        some = f' ({held} blocking)' if 0 < held < len(standing) else ''
        out += f' · {len(standing)} earlier {kind}finding{s} still open{some}'
    verdict = (qa or {}).get('verdict')
    if verdict in QA_WORDS:
        out += ' · QA ' + QA_WORDS[verdict]
    return out


QA_WORDS = {'pass': 'verified', 'fail': 'found problems', 'partial': 'partly verified', 'skipped': 'not needed'}
