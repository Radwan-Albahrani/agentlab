"""Docket's reviews by the companion. The owner's agent works its Docket (image/accounts/pipeline.py); when a card's
pull request is ready for review, the agent hands it here (BOX/review-<card>.json: {repo, number}) and the companion
reviews it like any other, as its GitHub App, then hands the verdict back (review-<card>.result.json: {state: done,
verdict: approve|changes, summary, url, findings}). Without a GitHub App, or when the review ends without publishing,
the result says refused and the agent reviews in its own chat. The files are the whole record (nothing in State)."""

import os
import re

from companion import read_json, write_json

from . import machine, reviews
from .config import FILES, log
from .state import lock, review_of, state
from .t3db import stamp

BOX = os.path.join(FILES, 'docket')
REQUEST = re.compile(r'^review-([\w-]{1,80})\.json$')  # a card id has no dot: never a .taken or .result file
TAKEN = re.compile(r'^review-([\w-]{1,80})\.taken\.json$')
REPO = re.compile(r'^[\w.-]+/[\w.-]+$')


def tick() -> None:
    if not os.path.isdir(BOX):
        return
    for name in sorted(os.listdir(BOX)):
        if m := TAKEN.match(name):
            _follow(m.group(1))
        elif m := REQUEST.match(name):
            _take(m.group(1))


def _path(card: str, kind: str = '') -> str:
    return os.path.join(BOX, f'review-{card}{kind}.json')


def _result(card: str, data: dict[str, object]) -> None:
    write_json(_path(card, '.result'), data)


def _take(card: str) -> None:
    ask = read_json(_path(card), None)
    os.remove(_path(card))
    repo, number = (ask or {}).get('repo'), (ask or {}).get('number')
    if not isinstance(repo, str) or not REPO.match(repo) or not isinstance(number, int) or number <= 0:
        _result(card, {'state': 'refused', 'problem': 'not a pull request'})
        return
    with lock:
        problem = reviews.request(repo, number)
    if problem and 'already being reviewed' not in problem:
        log('docket review refused:', card, problem)
        _result(card, {'state': 'refused', 'problem': problem})
        return
    write_json(_path(card, '.taken'), {'pr': f'{repo}#{number}', 'asked': stamp()})


def _follow(card: str) -> None:
    taken = read_json(_path(card, '.taken'), {})
    pr, asked = str(taken.get('pr') or ''), str(taken.get('asked') or '')
    with lock:
        _, task = reviews.latest(pr)
        queued = any(q['id'] == pr for q in state.get('review_queue', []))
        if task is None or queued or machine.running(task) or task.get('start', '') < asked:
            return  # still queued, running, or only an older review so far
        r = review_of(task)
    if not r.get('published'):
        _result(card, {'state': 'refused', 'problem': f'the review ended without publishing ({machine.outcome(task)})'})
    else:
        counts, detail = r.get('counts'), r.get('detail')
        changes = bool(counts and (counts['blocking'] or counts['open_blocking']))
        findings = [
            {'title': f['title'], 'path': f['path'], 'line': f['line'], 'body': f['body']}
            for f in (detail['findings'] if detail else [])
        ]
        _result(card, {'state': 'done', 'verdict': 'changes' if changes else 'approve',
                       'summary': r.get('summary') or '', 'url': r.get('url') or '', 'findings': findings})  # fmt: skip
    os.remove(_path(card, '.taken'))
