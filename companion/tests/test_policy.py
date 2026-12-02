"""The notice policy (policy.py), pure: where each kind of notice to the owner goes, and which rules apply to a piece
of work. The hub runs the same file."""

import random

import pytest

import policy
from policy import decide, first, matches, prefs, rule

APPS = ('slack', 'telegram', 'whatsapp')
BOTH = {'slack', 'telegram'}


def work(origin='slack', **more):
    return {'origin': origin, 'work': 'task', 'by': 'owner', 'access': True, 'project': '', 'text': '', **more}


def made(n, match, action, enabled=True, note=''):
    """A checked rule at position n."""
    r, why = rule(
        {'id': f'{n:x}', 'position': n, 'enabled': enabled, 'match': match, 'action': action, 'note': note}, APPS
    )
    assert r, why
    return r


def where(kind, origin, wanted=None, home='slack', reachable=BOTH, rules=()):
    return decide(kind, work(origin), rules, prefs(wanted or {}, APPS), home, reachable)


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


def test_a_matching_rule_beats_the_kinds_preference_and_the_first_match_wins():
    rules = [
        made(2, {}, {'do': 'notify', 'to': 'slack'}),
        made(1, {'came_in_on': 'telegram'}, {'do': 'notify', 'to': 'whatsapp'}),
        made(0, {'came_in_on': 'telegram'}, {'do': 'notify', 'to': 'slack'}, enabled=False),
    ]
    reachable = {*APPS}
    got = where('approval', 'telegram', {'approval': 'home'}, reachable=reachable, rules=rules)
    assert got == {'to': 'whatsapp', 'why': 'rule 2'}  # the disabled one is skipped
    assert where('approval', 'whatsapp', reachable=reachable, rules=rules)['to'] == 'slack'  # the catch-all
    named = [made(0, {}, {'do': 'notify', 'to': 'telegram'}, note='Everything on Telegram')]
    assert where('review', 'slack', rules=named)['why'] == 'rule "Everything on Telegram"'


def test_first_match_is_per_kind_of_action():
    rules = [made(0, {}, {'do': 'notify', 'to': 'home'}), made(1, {}, {'do': 'instructions', 'text': 'Be brief.'})]
    assert first(work(), rules, 'instructions') == rules[1]
    assert first(work(), rules, 'approval') is None


@pytest.mark.parametrize(
    ('match', 'yes', 'no'),
    [
        ({'came_in_on': 'telegram'}, {'origin': 'telegram'}, {'origin': 'slack'}),
        ({'work': ['review', 'post']}, {'work': 'post'}, {'work': 'task'}),
        ({'by': 'owner'}, {'by': 'owner'}, {'by': 'person', 'access': True}),
        ({'by': 'person'}, {'by': 'person', 'access': False}, {'by': 'owner'}),
        ({'by': 'access'}, {'by': 'person', 'access': True}, {'by': 'person', 'access': False}),
        ({'project': '/workspace/app'}, {'project': '/workspace/app/mobile'}, {'project': '/workspace/web'}),
        ({'words': ['Mobile', 'ios']}, {'text': 'the iOS build'}, {'text': 'the web build'}),
        ({'came_in_on': 'slack', 'work': ['task']}, {}, {'work': 'review'}),  # every part must hold
    ],
)
def test_each_match_part(match, yes, no):
    assert matches(work(**yes), match) and not matches(work(**no), match)


@pytest.mark.parametrize(
    ('raw', 'why'),
    [
        ({'match': {'came_in_on': 'signal'}, 'action': {'do': 'approval'}}, 'it came in on an app it does not run'),
        ({'match': {}, 'action': {'do': 'shout'}}, 'then must be one of notify, instructions, approval, post'),
        ({'match': {}, 'action': {'do': 'post', 'channel': ' '}}, 'a post needs a channel'),
        ({'match': {'words': ['  ']}, 'action': {'do': 'approval'}}, 'words needs at least one word'),
        ({'match': {}, 'action': {'do': 'notify', 'to': 'signal'}}, 'notices go home or to an app it runs'),
        (
            {'match': {}, 'action': {'do': 'instructions', 'text': 'x' * 4001}},
            'the instructions are longer than 4000 characters',
        ),
        ({'match': {'colour': 'red'}, 'action': {'do': 'approval'}}, "unknown match part 'colour'"),
        ({'match': {}, 'action': {'do': 'approval'}, 'id': 'not hex'}, 'its id is not hex'),
    ],
)
def test_a_rule_is_refused_with_why(raw, why):
    assert rule({'id': 'a1', 'position': 0, **raw}, APPS) == (None, [why])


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
        rules = [
            made(n, {'came_in_on': rnd.choice(APPS)}, {'do': 'notify', 'to': rnd.choice(('home', *APPS))})
            for n in range(rnd.randrange(3))
        ]
        kind = rnd.choice(policy.KINDS)
        to = decide(kind, work(origin), rules, prefs(wanted, APPS), home, reachable)['to']
        assert to == 'origin' or (to in reachable and to != (origin or home))
