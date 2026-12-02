"""The owner's agent hands a Docket card's PR to the companion and reads back its verdict (bot/docketreviews.py)."""

import json
import os

import pytest

from bot import docketreviews, reviews
from bot.t3db import stamp


@pytest.fixture
def box(monkeypatch, tmp_path):
    monkeypatch.setattr(docketreviews, 'BOX', str(tmp_path))
    asked = []
    monkeypatch.setattr(reviews, 'request', lambda repo, number: asked.append((repo, number)) or '')
    return tmp_path, asked


def hand(folder, card, data):
    with open(folder / f'review-{card}.json', 'w') as f:
        json.dump(data, f)


def result(folder, card):
    path = folder / f'review-{card}.result.json'
    return json.loads(path.read_text()) if path.exists() else None


def review_task(start, published=True, blocking=0, running=False):
    review = {'id': 'acme/app#12', 'summary': 'One bug', 'url': 'https://github.com/acme/app/pull/12#review'}
    if published:
        review.update(published='abc', counts={'findings': 1, 'blocking': blocking, 'open': 0, 'open_blocking': 0, 'qa': ''},
                      detail={'findings': [{'title': 'Off by one', 'severity': 'major', 'lane': 'logic', 'path': 'a.py',
                                            'line': 3, 'start_line': None, 'body': 'Use <=', 'link': ''}],
                              'qa': {'verdict': '', 'text': '', 'url': ''}, 'review_url': ''})  # fmt: skip
    turn = {'state': 'running' if running else 'ended', 'outcome': '' if running else 'answered'}
    return {'start': start, 'turn': turn, 'review': review}


def test_a_handed_pr_is_reviewed_and_its_verdict_handed_back_with_the_findings(box, monkeypatch):
    folder, asked = box
    hand(folder, 'card-1', {'repo': 'acme/app', 'number': 12})
    monkeypatch.setattr(reviews, 'latest', lambda pr: ('k', review_task('2020-01-01T00:00:00.000Z')))  # an older one
    docketreviews.tick()
    assert asked == [('acme/app', 12)] and not os.path.exists(folder / 'review-card-1.json')
    assert result(folder, 'card-1') is None  # only an older review so far
    later = stamp()
    monkeypatch.setattr(reviews, 'latest', lambda pr: ('k', review_task(later, running=True)))
    docketreviews.tick()
    assert result(folder, 'card-1') is None
    monkeypatch.setattr(reviews, 'latest', lambda pr: ('k', review_task(later, blocking=1)))
    docketreviews.tick()
    got = result(folder, 'card-1')
    assert (got['state'], got['verdict'], got['summary']) == ('done', 'changes', 'One bug')
    assert got['findings'] == [{'title': 'Off by one', 'path': 'a.py', 'line': 3, 'body': 'Use <='}]
    assert not os.path.exists(folder / 'review-card-1.taken.json')


def test_without_a_github_app_or_a_published_review_the_agent_is_told_to_review_itself(box, monkeypatch):
    folder, _ = box
    monkeypatch.setattr(reviews, 'request', lambda repo, number: 'the GitHub App is not set up yet')
    hand(folder, 'card-1', {'repo': 'acme/app', 'number': 12})
    hand(folder, 'card-2', {'repo': 'not a repo', 'number': 1})
    docketreviews.tick()
    assert result(folder, 'card-1') == {'state': 'refused', 'problem': 'the GitHub App is not set up yet'}
    assert result(folder, 'card-2')['state'] == 'refused'
    monkeypatch.setattr(reviews, 'request', lambda repo, number: '')
    hand(folder, 'card-3', {'repo': 'acme/app', 'number': 12})
    docketreviews.tick()
    monkeypatch.setattr(reviews, 'latest', lambda pr: ('k', review_task(stamp(), published=False)))
    docketreviews.tick()
    assert result(folder, 'card-3')['state'] == 'refused'
