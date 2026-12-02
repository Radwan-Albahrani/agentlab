"""Environment, secrets and paths (read once at start) and the hub-editable settings (re-read on every use)."""

import os
import time
from typing import Any

from companion import Companion
from settings_rule import normalise
from tables import Choice, Field

SECRETS = os.environ.get('COMPANION_SECRETS', '/secrets')


def secret(name: str) -> str:
    with open(os.path.join(SECRETS, name)) as f:
        return f.read().strip()


def optional_secret(name: str) -> str:
    """The secret, or '' when the file is missing."""
    try:
        return secret(name)
    except OSError:
        return ''


NAME = os.environ.get('COMPANION_NAME', 'Companion')
ID = os.environ.get('COMPANION_ID', NAME.lower())
# The chat apps it runs (COMPANION_APPS, comma-separated; its home app first: where what belongs to no conversation
# goes), each with its own secrets.
APP_IDS: tuple[str, ...] = tuple(  # chat.AppId values, checked there
    a.strip().lower() for a in (os.environ.get('COMPANION_APPS') or 'slack').split(',') if a.strip()
) or ('slack',)
# The companion's other chat apps, still missing required secrets (base/run.py leaves them out of COMPANION_APPS).
NEEDS_SETUP: tuple[str, ...] = tuple(a for a in (os.environ.get('COMPANION_NEEDS_SETUP') or '').split(',') if a)
# Each app's secrets, by file: Slack's kept their first names; every other app's start with its own. WhatsApp has no
# owner file: the account linked to it is the owner's own (learn_owner).
OWNER_FILES = {'slack': 'owner.txt', 'telegram': 'telegram-owner.txt'}
TOKEN_FILES = {'slack': 'bot-token.txt', 'telegram': 'telegram-bot-token.txt', 'whatsapp': 'whatsapp-gowa.env'}
# The owner's user id in each app it runs: the only person it works for, whichever app they write from.
OWNERS: dict[str, str] = {app: secret(OWNER_FILES[app]) for app in APP_IDS if app in OWNER_FILES}
OWNER = OWNERS.get(APP_IDS[0], '')  # in its first app (chat.MAIN_APP); '' for WhatsApp until a restart after linking


def is_owner(uid: str | None) -> bool:
    """The owner, whichever app they write from (each app's ids are its own, so they never collide)."""
    return bool(uid) and uid in OWNERS.values()


def owner_in(app: str) -> str:
    """The owner's user id in `app`, or '' when the companion doesn't run it (or, on WhatsApp, before linking)."""
    return OWNERS.get(app, '')


def learn_owner(app: str, uid: str) -> None:
    """The owner's id in an app where it is whoever linked their account to the companion (WhatsApp)."""
    if uid:
        OWNERS[app] = uid
    else:
        OWNERS.pop(app, None)


AGENT = os.environ.get('COMPANION_AGENT', 'agent')
BRIDGE = os.environ.get('COMPANION_BRIDGE', f'http://agent-{AGENT}:8790')  # the agent's Accounts bridge
T3 = os.environ.get('COMPANION_T3', '/t3')  # the agent's ~/.t3/userdata (read-only)
# Same folder twice: FILES as mounted here, AGENT_FILES as the agent sees it.
FILES = os.path.join(os.environ.get('COMPANION_FILES', '/files'), ID)
AGENT_FILES = f'/workspace/.companion/{ID}'
DATA = os.environ.get('COMPANION_DATA', '/data')
# Seconds.
POLL = 1.5  # a turn's end is seen within this, plus the time a poll takes (main.poll)
SLOW_POLL = 3  # a poll longer than this is logged
ASKS_POLL = 0.5
SETTLE = 60  # an orchestrator's wait for more workers before its turn counts as finished
RESUME_GRACE = 5 * 60  # T3 resumes runs a restart interrupted; this long it gets before the turn counts as over
AGENT_DOWN_LIMIT = 30 * 60  # while the agent is unreachable nothing is concluded, for at most this long
STATUS_EVERY = 8  # minimum between live edits of a "thinking" line
REQ_SETTLE = 20  # wait for a burst of messages to the owner to finish
RECENT = 15 * 60  # a new (non-thread) message's context in a channel: the messages this long before it
RECENT_DM = 3 * 86400  # ...and in a DM, one conversation with one person (up to DM_LINES messages)
DM_LINES = 20
HISTORY_DAYS = 3  # what the companion did with the asker lately, from its own records

# Team and dry-run modes, and errands, read the owner's own conversations: only Slack's user token can (chat.ACTS_AS_OWNER;
# chat imports this module, so whether Slack is one of its apps decides here).
OWNER_MODES = 'slack' in APP_IDS
ALL_MODES: list[Choice] = [
    {
        'value': 'tag',
        'label': 'Restricted',
        'help': 'Only when someone tags it.'
        + (" A tag on someone's message runs it as an errand for them." if OWNER_MODES else ''),
    },
    {
        'value': 'team',
        'label': 'Team',
        'help': 'Also picks up small errands people send you; replies still wait for your Send.',
    },
    {
        'value': 'owner',
        'label': 'Dry run',
        'help': 'Practice: you play the colleague, and nothing is ever sent to anyone else.',
    },
]
MODES = ALL_MODES if OWNER_MODES else ALL_MODES[:1]
REVIEW_CHOICES: list[Choice] = [  # 'team' reads the workspace's members: Slack only
    {'value': 'team', 'label': 'Everyone on the team', 'help': 'Not guests or other workspaces.'},
    {'value': 'access', 'label': 'People who can give it work'},
    {'value': 'off', 'label': 'Only you'},
]
# Grouped by the question a person comes to settings with (the hub shows one group at a time); help is one line.
SCHEMA: list[Field] = [
    {
        'key': 'mode',
        'label': 'When it takes work',
        'type': 'choice',
        'options': MODES,
        'help': '',
        'default': 'tag',
        'group': 'who',
    },
    {
        'key': 'access',
        'label': 'People who can give it work',
        'type': 'people',
        'when': {'mode': ['tag', 'team']},
        'default': [],
        'help': f'Besides you, they can tag or DM @{NAME}. Anything sensitive they ask for waits for your OK.',
        'group': 'who',
    },
    {
        'key': 'requests_channel',
        'label': 'Requests channel',
        'type': 'text',
        'source': 'channels',
        'default': '',
        'when': {'mode': ['tag', 'team']},
        'help': f'Anyone can tag @{NAME} there (invite it first); you approve each ask, and it answers in the thread.',
        'group': 'who',
    },
    {
        'key': 'review_requests',
        'label': 'Who can ask for reviews',
        'type': 'choice',
        'options': [o for o in REVIEW_CHOICES if OWNER_MODES or o['value'] != 'team'],
        'when': {'mode': ['tag', 'team']},
        'default': 'team' if OWNER_MODES else 'access',
        'help': 'They send it a pull request link; the review joins your batch and they get the result.',
        'group': 'reviews',
    },
    {
        'key': 'review_slots',
        'label': 'Reviews at a time',
        'type': 'choice',
        'options': [{'value': str(n), 'label': str(n)} for n in range(1, 7)],
        'default': '4',
        'help': 'More finishes a batch sooner and uses more memory.',
        'group': 'reviews',
    },
    {
        'key': 'github_user',
        'label': 'Your GitHub username',
        'type': 'text',
        'source': 'github_people',  # the hub offers a picker of the people the GitHub App sees
        'default': '',
        'help': 'Your own pull requests are listed first.',
        'group': 'reviews',
    },
    {
        'key': 'github_people',
        'label': 'GitHub people',
        'type': 'links',
        'default': [],
        'help': 'Pair someone with their GitHub name and they get their review results.',
        'group': 'reviews',
    },
    {
        'key': 'qa_evidence_repo',
        'label': 'QA screenshots repository',
        'type': 'text',
        'default': '',
        'source': 'github_repos',  # the hub offers a picker of the private repos the GitHub App is installed on
        'help': 'A private repository for QA screenshots, never the reviewed one; pruned after 60 days.',
        'group': 'reviews',
    },
    {
        'key': 'publish_channel',
        'label': 'Product updates channel',
        'type': 'text',
        'source': 'channels',  # the hub offers a picker of the channels the bot can see
        'default': '',
        'help': 'Where approved product-update drafts are posted.',
        'group': 'posts',
    },
    {
        'key': 'org',
        'label': 'Where you work',
        'type': 'text',
        'default': 'the company',
        'help': 'Tells the agent who counts as a colleague and what is outside.',
        'group': 'advanced',
    },
    {
        'key': 'default_project',
        'label': 'Default project',
        'type': 'text',
        'default': '/workspace',
        'help': "The folder in the agent's /workspace for tasks that name no project.",
        'group': 'advanced',
    },
    {
        'key': 'auto_retry',
        'label': 'Retry when the model is busy',
        'type': 'bool',
        'default': True,
        'help': 'Says "continue" after 30 s, 90 s and 3 min when a run fails on capacity or rate limits.',
        'group': 'advanced',
    },
    {
        'key': 'fast_start',
        'label': 'Quick answers on the fast model',
        'type': 'bool',
        'default': True,
        'help': "Simple asks start on the agent's fast model, which hands bigger work to its default model.",
        'group': 'advanced',
    },
]

COMP = Companion(ID, AGENT, DATA, SCHEMA)


def mode() -> str:
    return COMP.setting('mode')


def home() -> str:
    """The app the owner made home on the hub ('' when none is set: chat.home() then takes its first app)."""
    return COMP.config()['home']


def paused() -> list[str]:
    """The apps the owner turned off on the hub (chat reads them once, at start: pausing restarts the companion)."""
    return COMP.config()['paused']


def notice_prefs() -> dict[str, str]:
    """{notice kind: destination} as the owner set them on the hub, unchecked (notices.py checks them with policy)."""
    return COMP.config()['notices']


def rules() -> list[dict[str, Any]]:
    """The routing rules as the owner saved them on the hub, unchecked (notices.py checks each with policy)."""
    return COMP.config()['rules']


# Each channel's features, by the transport capability that makes them possible (chat.features: those its app has).
# The hub shows each as a switch on that channel's card and stores the owner's choice (COMP.config()['features']).
FEATURES: dict[str, Field] = {
    'ACTS_AS_OWNER': {
        'key': 'errands',
        'label': 'Errands from your own conversations',
        'help': f'{NAME} notices what people ask you directly and offers to handle it as you.',
        'type': 'bool',
        'default': True,
    },
    'TOPICS': {
        'key': 'topics',
        'label': 'Topics as task threads',
        'help': 'Each task gets a topic of its own in your private chat.',
        'type': 'bool',
        'default': True,
    },
    'TRIGGER': {
        'key': 'trigger',
        'label': 'Word that calls it',
        'help': f'In any chat, a message of yours that starts with it calls {NAME} there (a slash, then 1-30 letters).',
        'type': 'text',
        'default': f'/{ID}',
    },
}


def feature(app: str, key: str) -> Any:
    """A feature's value on one app's channel: the owner's, checked with its Field, else its default."""
    field = next(f for f in FEATURES.values() if f['key'] == key)
    stored = COMP.config()['features'].get(app, {})
    value, _refused = normalise(field, stored.get(key, field['default']))
    return value


def instructions(scope: str) -> str:
    """The owner's instructions for `scope`: 'companion' (everywhere) or an app id (its conversations only)."""
    return COMP.config()['instructions'].get(scope, '').strip()


def dry_run() -> bool:
    """Dry-run mode (stored as 'owner'): the owner plays the colleague and nothing goes to anyone else."""
    return mode() == 'owner'


def access_list() -> list[str]:
    """The people the owner gave access to (the hub's 'access' setting)."""
    return COMP.setting('access') or []


def has_access(user: str | None) -> bool:
    """The owner, or someone they gave access to (not in dry run)."""
    return is_owner(user) or (not dry_run() and user in access_list())


def give_access(user: str, on: bool) -> bool:
    """The owner gave `user` access (on) or took it back from a chat app (the hub writes the same setting); False when
    it already was so."""
    people = access_list()
    if (user in people) == on:
        return False
    COMP.set_settings({'access': [*people, user] if on else [p for p in people if p != user]})
    return True


def auto_retry() -> bool:
    return COMP.setting('auto_retry')


def fast_start() -> bool:
    return COMP.setting('fast_start')


def org() -> str:
    return (COMP.setting('org') or '').strip() or 'the company'


def default_project() -> str:
    return (COMP.setting('default_project') or '').strip() or '/workspace'


def replace_channel(old: str, new: str) -> list[str]:
    """Rewrite the channel settings that hold `old` to `new` (a Telegram group that became a supergroup got a new id);
    returns their keys."""
    keys = [f['key'] for f in SCHEMA if f.get('source') == 'channels' and COMP.setting(f['key']) == old]
    COMP.set_settings(dict.fromkeys(keys, new))
    return keys


def requests_channel() -> str:
    return (COMP.setting('requests_channel') or '').strip()


def publish_channel() -> str:
    return (COMP.setting('publish_channel') or '').strip()


def evidence_repo() -> str:
    return (COMP.setting('qa_evidence_repo') or '').strip()


def review_slots() -> int:
    """How many reviews run at once (hub setting, applies live)."""
    try:
        return max(1, int(COMP.setting('review_slots')))
    except TypeError, ValueError:
        return 4


def slack_for_github(login: str | None) -> str:
    """The Slack user id linked to this GitHub login (case-insensitive), or ''."""
    login = (login or '').casefold()
    return next((p['slack'] for p in COMP.setting('github_people') if login and p['github'].casefold() == login), '')


def work_tools() -> str:
    """Prompt text describing the owner's work tools, from the optional secret work-tools.md."""
    return optional_secret('work-tools.md')


def log(*a: object) -> None:
    print(time.strftime('%H:%M:%S'), *a, flush=True)
