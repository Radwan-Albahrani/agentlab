"""The notice policy (policy.py), pure: where each kind of notice to the owner goes. The hub runs the same file."""

import random

import pytest

import policy
from policy import decide, prefs

APPS = ('slack', 'telegram', 'whatsapp')
BOTH = {'slack', 'telegram'}


def where(kind, origin, wanted=None, home='slack', reachable=BOTH):
    return decide({'kind': kind, 'origin': origin}, prefs(wanted or {}, APPS), home, reachable)


def test_with_no_config_every_kind_goes_where_the_work_started():
    for kind in policy.KINDS:
        for origin in ('slack', 'telegram'):
            assert where(kind, origin) == {'to': 'origin', 'why': f'kind {kind}'}


@pytest.mark.parametrize(
    ('wanted', 'origin', 'to'),
    [
        ('home', 'telegram', 'slack'),  # home is Slack
        ('home', 'slack', 'origin'),  # home is where it started: its own place there
        ('telegram', 'slack', 'telegram'),
        ('telegram', 'telegram', 'origin'),
        ('origin', 'telegram', 'origin'),
    ],
)
def test_a_kind_goes_where_its_preference_says(wanted, origin, to):
    assert where('approval', origin, {'approval': wanted})['to'] == to
    assert where('question', origin, {'approval': wanted})['to'] == 'origin'  # only that kind


@pytest.mark.parametrize(
    ('reachable', 'home', 'to'),
    [
        ({'slack'}, 'slack', 'origin'),  # Telegram can't be reached: home is where it started
        ({'slack', 'whatsapp'}, 'whatsapp', 'whatsapp'),  # home, reachable
        ({'slack'}, 'whatsapp', 'origin'),  # neither: where it started
    ],
)
def test_a_destination_that_cant_be_reached_falls_back_to_home_then_the_origin(reachable, home, to):
    d = where('approval', 'slack', {'approval': 'telegram'}, home=home, reachable=reachable)
    assert d == {'to': to, 'why': 'fallback: telegram is not reachable'}


def test_the_origin_is_never_a_fallback_reason():
    assert where('approval', 'telegram', reachable=set())['to'] == 'origin'  # its own conversation, as today


def test_work_from_the_hub_has_home_as_its_origin():
    assert where('finished', '')['to'] == 'origin'
    assert where('finished', '', {'finished': 'telegram'})['to'] == 'telegram'
    assert where('finished', '', {'finished': 'slack'}, home='slack')['to'] == 'origin'


def test_prefs_fill_in_defaults_and_drop_what_they_dont_know():
    got = prefs(
        {'approval': 'telegram', 'review': 'home', 'digest': 'slack', 'failed': 'signal'}, ('slack', 'telegram')
    )
    assert got == {
        'approval': 'telegram',
        'question': 'origin',
        'finished': 'origin',
        'failed': 'origin',
        'review': 'home',
    }
    assert prefs({'approval': 'telegram'}, ('slack',))['approval'] == 'origin'  # an app it no longer runs


def test_decide_never_picks_an_app_outside_reachable_and_the_origin():
    rnd = random.Random(7)
    dests = ('origin', 'home', *APPS, 'signal')
    for _ in range(2000):
        origin = rnd.choice(('', *APPS))
        home = rnd.choice(APPS)
        reachable = {a for a in APPS if rnd.random() < 0.5}
        wanted = {k: rnd.choice(dests) for k in policy.KINDS if rnd.random() < 0.7}
        kind = rnd.choice(policy.KINDS)
        to = decide({'kind': kind, 'origin': origin}, prefs(wanted, APPS), home, reachable)['to']
        assert to == 'origin' or (to in reachable and to != (origin or home))
