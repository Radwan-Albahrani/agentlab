"""Failure handling, one owner per meaning: a refused send (chat.must), a message that is gone (chat.gone), background
work (jobs.guarded, jobs.run_later) and lookups that failed (asked again, never cached)."""

import threading
import time

import pytest

from bot import chat, errands, jobs, requests, slack
from bot.jobs import run_later as real_run_later  # conftest runs later jobs at once; these tests need the thread


def test_a_refused_send_raises_with_the_apps_reason_else_names_what_was_refused(monkeypatch):
    monkeypatch.setattr(chat, 'last_error', lambda: 'channel_not_found')
    with pytest.raises(chat.RefusedError, match=r'^channel_not_found$'):
        chat.must(None, 'the card')
    monkeypatch.setattr(chat, 'last_error', lambda: '')
    with pytest.raises(RuntimeError, match=r'^Slack refused the card$'):
        chat.must(False, 'the card')
    assert chat.must('17.5', 'the card') == '17.5' and chat.must(True, 'the edit') is True


def test_callers_keep_their_failure_texts(fresh_bot, monkeypatch):
    monkeypatch.setattr(chat, 'post', lambda *a, **kw: None)
    monkeypatch.setattr(chat, 'last_error', lambda: '')
    with pytest.raises(RuntimeError, match=r'^Slack refused the card$'):
        errands._card('D_OWNER', None, 't', 'md', 'note', [])
    monkeypatch.setattr(chat, 'last_error', lambda: 'not_in_channel')
    with pytest.raises(RuntimeError, match=r'^not_in_channel$'):
        errands._card('D_OWNER', None, 't', 'md', 'note', [])


def test_a_refused_post_of_the_real_transport_carries_slacks_reason(fresh_bot, monkeypatch):
    def refuse(**kw):
        raise RuntimeError("The request to the Slack API failed. {'ok': False, 'error': 'not_in_channel'}")

    monkeypatch.setattr(fresh_bot, 'chat_postMessage', refuse)
    with pytest.raises(chat.RefusedError, match='not_in_channel'):
        errands._card('C_RANDOM', None, 't', 'md', 'note', [])


def test_only_the_apps_own_gone_errors_mean_a_message_is_gone():
    assert chat.gone('D_OWNER', "The request to the Slack API failed. {'ok': False, 'error': 'message_not_found'}")
    assert chat.gone('D_OWNER', 'cant_update_message') and chat.gone('D_OWNER', 'edit_window_closed')
    assert not chat.gone('D_OWNER', "{'ok': False, 'error': 'ratelimited'}") and not chat.gone('D_OWNER', '')


@pytest.fixture
def logged(monkeypatch):
    lines = []
    monkeypatch.setattr(jobs, 'log', lambda *a: lines.append(' '.join(str(x) for x in a)))
    monkeypatch.setattr(jobs, '_failing', {})
    return lines


def test_a_guarded_failure_logs_its_line_one_traceback_per_new_error_and_its_recovery(logged):
    def broken(why):
        raise KeyError(why)

    jobs.guarded('polls', broken, 'x')
    jobs.guarded('polls', broken, 'x')
    assert [ln for ln in logged if 'failed' in ln] == ["polls failed: KeyError 'x'"] * 2
    assert sum('Traceback' in ln for ln in logged) == 1
    jobs.guarded('polls', broken, 'y')  # a new error: its traceback too
    assert sum('Traceback' in ln for ln in logged) == 2
    jobs.guarded('polls', lambda: None)
    assert logged[-1] == 'polls works again'
    jobs.guarded('polls', lambda: None)
    assert logged[-1] == 'polls works again' and sum('works again' in ln for ln in logged) == 1


def test_a_guarded_failure_is_scrubbed_where_asked(logged):
    def leaky():
        raise RuntimeError('https://api.telegram.org/bot123:SECRET/getMe failed')

    jobs.guarded('telegram handler', leaky, scrub=lambda s: s.replace('123:SECRET', '<token>'))
    assert logged and not any('SECRET' in ln for ln in logged)


def test_a_later_job_that_fails_is_logged_and_the_next_one_still_runs(logged):
    done = threading.Event()

    def lookup():
        raise KeyError('ts')

    real_run_later(lookup)
    real_run_later(done.set)
    assert done.wait(5)
    for _ in range(50):
        if any('failed' in ln for ln in logged):
            break
        time.sleep(0.05)
    assert any(ln.startswith(f'{lookup.__qualname__} failed: KeyError') for ln in logged)


def test_a_failed_lookup_is_asked_again_on_the_next_call(fresh_bot, monkeypatch):
    calls = []
    real = fresh_bot.users_info

    def flaky(user):
        calls.append(user)
        if len(calls) == 1:
            raise RuntimeError('ratelimited')
        return {'user': {'id': user, 'real_name': 'Salah'}}

    monkeypatch.setattr(fresh_bot, 'users_info', flaky)
    assert not requests.team_member('U_SALAH')
    assert requests.team_member('U_SALAH') and requests.team_member('U_SALAH')
    assert calls == ['U_SALAH', 'U_SALAH']  # the answer is kept, the failure was not

    calls.clear()
    assert slack.name('U_NEW') == 'U_NEW'  # unknown for now
    assert slack.name('U_NEW') == 'Salah' and slack.name('U_NEW') == 'Salah'
    assert calls == ['U_NEW', 'U_NEW']
    monkeypatch.setattr(fresh_bot, 'users_info', real)

    infos = []
    user = slack.owner_client()

    def info(channel):
        infos.append(channel)
        if len(infos) == 1:
            raise RuntimeError('ratelimited')
        return {'channel': {'is_im': True, 'user': 'U_OWNER'}}

    monkeypatch.setattr(user, 'conversations_info', info)
    assert not requests._self_dm('D_SELF')
    assert requests._self_dm('D_SELF') == requests._self_dm('D_SELF')
    assert len(infos) == 2
