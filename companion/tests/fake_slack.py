"""A fake Slack: the bot client and the owner's user-token client, recording what the bot sends."""

import json

OWNER = 'U_OWNER'
NAMES = {OWNER: 'Sam', 'U_SALAH': 'Salah', 'U_ALI': 'Ali Example'}


class FakeSlack:
    """Fake bot client recording messages, updates and uploads."""

    token = 'xoxb-test'

    def __init__(self):
        self.messages, self.updates, self.uploads, self.deleted = [], [], [], []
        self.sent = []  # messages and uploads, in the order they went
        self.threads = {}  # (channel, root ts) -> its messages, as conversations_replies gives them

    def chat_postMessage(self, **kw):  # noqa: N802 (Slack SDK method names)
        self.messages.append(kw)
        self.sent.append(kw)
        ts = f'{len(self.messages)}.0'
        root = kw.get('thread_ts') or ts
        posted = {'ts': ts, 'thread_ts': root, 'user': 'BCOMPANION', 'bot_id': 'B_COMPANION'}
        self.threads.setdefault((kw['channel'], root), []).append(
            posted | {'text': kw.get('text') or '', 'blocks': kw.get('blocks') or []}
        )
        return {'ts': ts}

    def chat_update(self, **kw):
        self.updates.append(kw)
        for (ch, _), msgs in self.threads.items():
            for m in msgs:
                if ch == kw['channel'] and m['ts'] == kw['ts']:
                    m.update(text=kw.get('text') or '', blocks=kw.get('blocks') or [])
        return {}

    def chat_delete(self, **kw):
        self.deleted.append(kw['ts'])
        for (ch, _), msgs in self.threads.items():
            if ch == kw['channel']:
                msgs[:] = [m for m in msgs if m['ts'] != kw['ts']]
        return {}

    def files_upload_v2(self, **kw):
        self.uploads.append(kw)
        self.sent.append(kw)
        return {'files': [{'id': f'F{len(self.uploads)}'}]}

    def files_info(self, file):
        n = int(file[1:])
        return {'file': {'shares': {'private': {self.uploads[n - 1]['channel']: [{'ts': f'{n}.5'}]}}}}

    def say(self, channel, root, ts, user, text, files=None):
        """Someone writes in a thread: it is there for conversations_replies; -> the Slack event."""
        msg = {'ts': ts, 'thread_ts': root, 'user': user, 'text': text} | ({'files': files} if files else {})
        self.threads.setdefault((channel, root), []).append(msg)
        return dict(msg, channel=channel, channel_type='im' if channel.startswith('D') else 'channel')

    def conversations_open(self, users):
        return {'channel': {'id': 'D_OWNER' if users == OWNER else 'D_' + users}}

    def conversations_history(self, **kw):
        if kw.get('channel') == 'D_SALAH':  # the owner's DM with Salah: not the bot's to read
            raise Exception("The server responded with: {'ok': False, 'error': 'channel_not_found'}")
        return {'messages': [{'text': 'head', 'blocks': [{'type': 'actions'}]}]}

    def conversations_replies(self, **kw):
        return {'messages': list(self.threads.get((kw['channel'], kw['ts']), []))}

    def conversations_info(self, channel):
        return {'channel': {'name': 'general', 'is_member': True}}

    def chat_getPermalink(self, **kw):  # noqa: N802
        return {'permalink': 'https://x.slack.com/archives/C1/p1'}

    def users_info(self, user):
        return {'user': {'real_name': NAMES.get(user, user), 'profile': {'image_48': f'https://img/{user}.png'}}}

    def auth_test(self):
        return {'user_id': 'BCOMPANION', 'url': 'https://x.slack.com/'}

    def users_list(self, **kw):
        return {
            'members': [
                {'id': 'U_ALI', 'name': 'ali', 'real_name': 'Ali Example', 'profile': {'display_name': 'Ali'}},
                {'id': 'U_ALI2', 'name': 'ali.k', 'real_name': 'Ali Khan', 'profile': {}},
                {'id': 'U_GONE', 'name': 'gone', 'real_name': 'Gone Person', 'deleted': True},
            ]
        }

    def conversations_list(self, **kw):
        return {
            'channels': [
                {'id': 'C_RANDOM', 'name': 'random', 'is_member': True},
                {'id': 'C_TECH', 'name': 'ask-tech', 'is_member': True},
                {'id': 'C_ELSEWHERE', 'name': 'elsewhere', 'is_member': False},
            ]
        }

    def reactions_add(self, **kw):
        return {}

    reactions_remove = reactions_add

    def actions(self):
        return [
            [e['action_id'] for b in m.get('blocks') or [] if b.get('type') == 'actions' for e in b['elements']]
            for m in self.messages
        ]

    def text(self):
        return json.dumps(self.messages + self.updates)


class FakeUserClient(FakeSlack):
    """Fake owner user-token client."""

    root_user = 'U_SALAH'

    def conversations_replies(self, **kw):
        return {'messages': [{'user': self.root_user, 'ts': kw.get('ts', '1.0'), 'text': 'please send the invoices'}]}

    def conversations_history(self, **kw):
        return {'messages': []}
