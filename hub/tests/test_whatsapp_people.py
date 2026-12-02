"""The people who may call a WhatsApp companion in their chat with its owner: added by number and removed on the hub, by
its owner alone, in the one `access` setting the bot's "/leafy /allow" and "/leafy /deny" also write."""

import json
import unittest
from pathlib import Path
from typing import Any
from unittest import mock

import test_hub  # noqa: F401  (the hub's test environment and example data)

import actions
import cluster
import routes
import scope
import store

FRIEND = '491701234567@s.whatsapp.net'


class WhatsAppPeople(unittest.TestCase):
    def setUp(self) -> None:
        self.settings = Path(store.companions._folder('scout'), 'settings.json')
        before = self.settings.read_bytes() if self.settings.exists() else None
        self.addCleanup(lambda: self.settings.write_bytes(before) if before is not None else self.settings.unlink())
        self.settings.write_text(json.dumps({'access': ['U_SALAH']}))
        apps = mock.patch.object(cluster, 'apps', lambda name: ['slack', 'whatsapp'])
        apps.start()
        self.addCleanup(apps.stop)

    def access(self) -> list[str]:
        return json.loads(self.settings.read_text())['access']

    def post(self, what: str, body: dict[str, Any]) -> str:
        handler, groups = routes.resolve(routes.POST, f'/api/companions/scout/{what}')
        return str(handler(groups, body, ''))

    def test_the_owner_adds_by_number_and_removes_keeping_everyone_else(self) -> None:
        self.assertIn('+491701234567 can call', self.post('whatsapp-allow', {'phone': '+49 (170) 123-4567'}))
        self.post('whatsapp-allow', {'phone': '0049 170 1234567'})  # the same person, once
        self.assertEqual(self.access(), ['U_SALAH', FRIEND])
        self.post('whatsapp-deny', {'person': FRIEND})
        self.assertEqual(self.access(), ['U_SALAH'])

    def test_a_number_needs_its_country_code(self) -> None:
        for phone in ('0170 1234567', '12', '+49 abc', ''):
            with self.subTest(phone), self.assertRaisesRegex(ValueError, 'country code'):
                self.post('whatsapp-allow', {'phone': phone})
        with self.assertRaisesRegex(ValueError, 'not a WhatsApp person'):
            self.post('whatsapp-deny', {'person': 'U_SALAH'})  # Slack's people are Slack's to change
        self.assertEqual(self.access(), ['U_SALAH'])

    def test_a_page_shown_before_a_change_on_the_phone_brings_nobody_back(self) -> None:
        self.post('whatsapp-allow', {'phone': '+491701234567'})
        self.settings.write_text(json.dumps({'access': ['U_SALAH']}))  # "/leafy /deny" in their chat meanwhile
        self.post('whatsapp-allow', {'phone': '+447700900123'})
        self.assertEqual(self.access(), ['U_SALAH', '447700900123@s.whatsapp.net'])

    def test_each_chat_apps_group_changes_one_person_leaving_the_others_as_the_file_has_them(self) -> None:
        self.settings.write_text(json.dumps({'access': ['U_SALAH', '3003', FRIEND]}))
        self.post('settings', {'key': 'access', 'person': 'U_ALI', 'on': True})  # the Slack group's picker
        self.post('settings', {'key': 'access', 'person': '3003', 'on': False})  # the Telegram group's Remove
        self.assertEqual(self.access(), ['U_SALAH', FRIEND, 'U_ALI'])
        with self.assertRaisesRegex(ValueError, 'Not a Slack person'):
            self.post('settings', {'key': 'access', 'person': 'bad id', 'on': True})

    def test_only_its_owner_and_only_on_whatsapp(self) -> None:
        scope.use(scope.Viewer('boss@example.com', True, frozenset()))  # an admin, but not the person it works for
        try:
            for what in ('whatsapp-allow', 'whatsapp-deny'):
                with self.subTest(what), self.assertRaises(routes.ForbiddenError):
                    routes.resolve(routes.POST, f'/api/companions/scout/{what}')
        finally:
            scope.use(scope.ADMIN)
        with mock.patch.object(cluster, 'apps', lambda name: ['slack']), self.assertRaisesRegex(ValueError, 'not on'):
            actions.companion('scout', 'whatsapp-allow', {'phone': '+491701234567'})
        self.assertEqual(self.access(), ['U_SALAH'])


if __name__ == '__main__':
    unittest.main()
