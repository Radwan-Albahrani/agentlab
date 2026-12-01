"""The assembled bot (bot.main imports every module) wires every button and listener its modules register."""

import ast
import glob
import os

import bot.main  # noqa: F401  (registers everything, as the running bot does)
from bot import cases, errands, ledger, machine, slack, tasks

BOT = os.path.dirname(os.path.dirname(__file__)) + '/bot'
STYLES = (None, 'primary', 'danger')


def button_ids() -> set[str]:
    """Every action id in a Button tuple (action, label, value, style) in bot/*.py; an f-string id as one example."""
    found = set()
    for path in glob.glob(f'{BOT}/*.py'):
        with open(path) as f:
            tree = ast.parse(f.read())
        for node in ast.walk(tree):
            if not isinstance(node, ast.Tuple) or len(node.elts) != 4:
                continue
            first, style = node.elts[0], node.elts[3]
            if not (isinstance(style, ast.Constant) and style.value in STYLES):
                continue
            if isinstance(first, ast.Constant) and isinstance(first.value, str):
                found.add(first.value)
            elif isinstance(first, ast.JoinedStr):
                found.add(''.join(v.value if isinstance(v, ast.Constant) else '0' for v in first.values))
    return found


def test_every_button_has_its_handler():
    ids = button_ids()
    assert {'errand_approve', 'post_send', 'inbox_decline', 'draft_post', 'poll_close', 'poll_vote_0'} <= ids
    for i in ids:
        assert any(m == i if isinstance(m, str) else m.fullmatch(i) for m, _ in slack._actions), i


def test_the_listeners_are_registered():
    assert errands._turn_ended in tasks._turn_end_listeners
    assert cases.status in machine._phase_listeners
    assert {cases._render, machine._items_changed} <= set(ledger._listeners)
