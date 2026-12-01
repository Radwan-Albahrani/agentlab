import json
from pathlib import Path

import pytest
from conftest import set_settings

from bot import config, slack
from companion import Companion


def test_defaults():
    assert config.mode() == 'tag'
    assert config.auto_retry() is True
    assert config.publish_channel() == 'C_UPDATES'


def test_a_change_on_the_page_is_picked_up_without_a_restart():
    set_settings({'mode': 'team', 'auto_retry': False, 'publish_channel': 'C123'})
    assert (config.mode(), config.auto_retry(), config.publish_channel()) == ('team', False, 'C123')


def test_an_invalid_choice_falls_back_to_the_default():
    set_settings({'mode': 'bogus'})
    assert config.mode() == 'tag'


def test_an_empty_channel_is_no_channel():
    set_settings({'publish_channel': '  '})
    assert config.publish_channel() == ''


class Granted(dict):
    def __init__(self, scopes):
        super().__init__(url='https://x.slack.com/')
        self.headers = {'x-oauth-scopes': scopes}


def test_scopes_the_manifest_asks_for_but_slack_did_not_grant_are_named():
    bot = slack.wanted_scopes('bot')
    assert 'im:read' in bot and 'chat:write' in bot and 'channels:read' in slack.wanted_scopes('user')
    assert slack.missing_scopes(Granted(','.join(s for s in bot if s != 'im:read')), 'bot') == ['im:read']
    assert slack.missing_scopes(Granted(','.join(bot) + ',links:read'), 'bot') == []
    assert slack.missing_scopes({'url': 'x'}, 'bot') == []  # unknown: no headers


TABLE = json.loads((Path(__file__).parent / 'settings_table.json').read_text(encoding='utf-8'))


@pytest.mark.parametrize('row', TABLE['rows'], ids=lambda r: f'{r["key"]}={r["value"]!r}')
def test_a_setting_reads_with_its_refused_entries_left_out(row, tmp_path):
    comp = Companion('t', 'agent', str(tmp_path), TABLE['fields'])
    (tmp_path / 'settings.json').write_text(json.dumps({row['key']: row['value']}))
    assert comp.setting(row['key']) == row['bot']


def test_a_setting_it_writes_has_the_bytes_the_hub_and_the_host_write(tmp_path):
    comp = Companion('t', 'agent', str(tmp_path), TABLE['fields'])
    comp.set_settings(TABLE['file']['values'])
    assert (tmp_path / 'settings.json').read_text(encoding='utf-8') == TABLE['file']['text']
