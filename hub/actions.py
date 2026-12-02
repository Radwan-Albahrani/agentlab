"""The page's button actions: each returns the toast text; ValueError carries a message for the user."""

import re
from collections.abc import Callable

import cluster
import display
import domains
import names
import notify
import scope
import store
from shapes import Json


def companion(name: str, what: str, b: Json) -> str:
    if name not in cluster.companions():
        raise ValueError('Unknown companion.')
    if what == 'restart':
        c = store.watch.companion_container(name)
        if not c:
            raise ValueError(f'No {name} container found.')
        store.watch.request(f'restart~{c}')
        return f'{cluster.display_name(name)} is restarting.'
    if what == 'remove':
        store.watch.request(f'remove~companion~{name}')
        return f'Removing {cluster.display_name(name)}; it stops within a minute.'
    if what == 'poll':
        store.companions.poll_change(name, b.get('poll', ''), b)
        return (
            'Poll closing.'
            if b.get('close')
            else f'Saved. {cluster.display_name(name)} updates the poll within seconds.'
        )
    if what in ('connect', 'disconnect'):
        app = str(b.get('app') or '')
        if app not in store.companions.APPS:
            raise ValueError(f'Pick {" or ".join(store.companions.APPS.values())}.')
        has = cluster.apps(name)
        if what == 'connect' and app in has:
            raise ValueError(f'{cluster.display_name(name)} is on {app.capitalize()} already.')
        if what == 'disconnect' and (app not in has or len(has) == 1):
            raise ValueError(f'{cluster.display_name(name)} needs at least one app.')
        store.watch.request(f'{what}~companion~{name}~{app}')
        label = store.companions.APPS[app]
        if what == 'connect':
            return f'Adding {label} to {cluster.display_name(name)}; it restarts with it in about a minute.'
        return f'Taking {label} off {cluster.display_name(name)}; it restarts without it in about a minute.'
    if what == 'whatsapp-link':  # the account linked becomes the owner's: only the person it works for links it
        if not scope.current().owns_companion(name):
            raise ValueError('Only the person this companion works for links their WhatsApp.')
        phone = str(b.get('phone') or '')
        store.companions.whatsapp_link(name, phone)
        return (
            'Asking WhatsApp for a code; it shows here in a few seconds.'
            if phone
            else 'The QR code shows here in a few seconds.'
        )
    if what in ('whatsapp-allow', 'whatsapp-deny'):  # the routes are its owner's alone
        on = what == 'whatsapp-allow'
        person = store.companions.whatsapp_person(str(b.get('phone') or '')) if on else str(b.get('person') or '')
        store.companions.set_whatsapp_access(name, person, on)
        return (
            f'+{person.split("@")[0]} can call {cluster.display_name(name)} in your WhatsApp chat with them.'
            if on
            else f'Taken back: they can no longer call {cluster.display_name(name)}.'
        )
    if what == 'home':
        app = str(b.get('app') or '')
        store.companion_config.set_home(name, app, scope.current().email)
        return f'{store.companions.APPS[app]} is home: what belongs to no conversation reaches you there.'
    if what == 'pause':
        app, paused = str(b.get('app') or ''), b.get('paused') is not False
        store.companion_config.set_paused(name, app, paused, scope.current().email)
        c = store.watch.companion_container(name)
        if c:  # the bot reads which apps are paused when it starts
            store.watch.request(f'restart~{c}')
        word = 'paused' if paused else 'on again'
        return f'{store.companions.APPS[app]} is {word}; {cluster.display_name(name)} restarts in a moment.'
    if what == 'notice':
        kind, dest = str(b.get('kind') or ''), str(b.get('dest') or '')
        store.companion_config.set_notice(name, kind, dest, scope.current().email)
        where = {'origin': 'where the work started', 'home': 'its home'}.get(dest) or store.companions.APPS[dest]
        return f'Saved: {kind} notices go to {where}. {cluster.display_name(name)} follows it within seconds.'
    if what == 'rule':
        new = not b.get('id')
        store.companion_config.save_rule(name, b, scope.current().email)
        return f'Rule {"added" if new else "saved"}. {cluster.display_name(name)} follows it within seconds.'
    if what == 'feature':
        app, key = str(b.get('app') or ''), str(b.get('key') or '')
        link = next((a for a in store.companions.companion(name)['apps'] if a['id'] == app), None)
        field = next((f for f in link['features'] if f['key'] == key), None) if link else None
        if not field:
            raise ValueError(f'{cluster.display_name(name)} has no such feature there.')
        value = store.companion_config.set_feature(name, app, field, b.get('value'), scope.current().email)
        return f'{field["label"]}: {"on" if value is True else "off" if value is False else value}.'
    if what == 'instructions':
        layer = str(b.get('scope') or '')
        store.companion_config.set_instructions(name, layer, str(b.get('text') or ''), scope.current().email)
        return f'Saved. {cluster.display_name(name)} follows them from its next new conversation.'
    if what == 'rule-delete':
        store.companion_config.delete_rule(name, str(b.get('id') or ''))
        return 'Rule deleted.'
    if what == 'rule-move':
        store.companion_config.move_rule(name, str(b.get('id') or ''), -1 if b.get('up') else 1)
        return 'Moved.'
    if what == 'test':
        app = str(b.get('app') or '')
        store.companions.test(name, app)
        return f'Sending you a test message on {store.companions.APPS[app]}.'
    if what == 'remirror':
        store.companions.remirror(name, str(b.get('task') or ''))
        return f'Copying the conversation again. {cluster.display_name(name)} removes the old copy as it goes.'
    if what == 'pulls':
        store.companions.pulls_refresh(name)
        return 'Refreshing.'
    if what == 'channels':
        store.companions.channels_refresh(name)
        return 'Refreshing the channel list.'
    if what == 'review':
        pr = store.companions.review(name, str(b.get('pr', '')))
        return f'Reviewing #{pr["number"]}. {cluster.display_name(name)} posts the result on the pull request.'
    if what == 'secret':
        changed = store.companions.save_secret(name, str(b.get('file', '')), str(b.get('value', '')))
        return f'Saved; {cluster.display_name(name)} restarts with it.' if changed else 'No change.'
    if what in ('decide', 'undo', 'change') and not scope.current().owns_companion(name):
        raise ValueError('Only the person this companion works for decides for it.')  # their decisions, not an admin's
    if what == 'decide':
        if not isinstance(b.get('approve'), bool):
            raise ValueError('Say yes or no.')
        row = store.companions.decide(name, str(b.get('id') or ''), b['approve'])
        if b['approve']:
            return f'{row["yes"]}: {cluster.display_name(name)} acts in {store.companions.HOLD_S:.0f} s.'
        return f'{row["no"]}: {cluster.display_name(name)} is on it.'
    if what == 'undo':
        store.companions.undo(name, str(b.get('id') or ''))
        return 'Undone: nothing was sent.'
    if what == 'change':
        store.companions.change(name, str(b.get('id') or ''), str(b.get('text') or ''))
        return f'Sent: {cluster.display_name(name)} changes it and asks you again.'
    if what == 'ask':
        channel = str(b.get('channel') or '')
        store.companions.ask(name, str(b.get('text') or ''), channel, bool(b.get('review', True)))
        # it works in your DM in the app it posts to, else its home app
        app = _channel_app(name, channel) if channel else store.companion_config.read(name)['home']
        where = store.companions.DMS.get(app, store.companions.DMS['slack'])
        return f'Sent. {cluster.display_name(name)} is on it; follow along in your {where}.'
    if b.get('person'):  # one person added or taken off a people setting
        f = store.companions.set_person(name, b.get('key', ''), str(b['person']), b.get('on') is True)
    else:
        f = store.companions.set_setting(name, b.get('key', ''), b.get('value'))
    return f'{f["label"]} saved. {cluster.display_name(name)} picks it up within seconds.'


def _channel_app(name: str, channel: str) -> str:
    """The chat app one of the companion's channels is in, as its heartbeat says; a heartbeat from before channels
    named their app: the companion's home app (its only one, unless it runs several)."""
    found = next((c for c in store.companions.channels(name) or [] if c['id'] == channel), None)
    return (found.get('app') if found else None) or cluster.app(name)


def service(what: str, b: Json) -> str:
    if b.get('name') not in domains.container_names():
        raise ValueError('Unknown container.')
    store.watch.request(f'{what}~{b["name"]}')
    return 'Restarting.' if what == 'restart' else 'Fetching logs…'


def config_deploy(b: Json) -> str:
    if b.get('id') not in {s['id'] for s in store.stacks.stacks()}:
        raise ValueError('Unknown stack.')
    store.watch.request('deploy~' + b['id'])
    return 'Deploying; the result shows under Deploys.'


SIZE = re.compile(r'^\d+(\.\d+)?[kmgt]?b?$', re.IGNORECASE)
RESERVE = re.compile(r'^\d{1,2}%$|^\d+(\.\d+)?[kmgt]?b?$', re.IGNORECASE)
NO_WATCHER = 'The host watcher (agentlab-watch) is not running, so nothing can change right now.'


def _limit_args(b: Json) -> dict[str, str]:
    out: dict[str, str] = {}
    memory, cpus = str(b.get('memory') or '').strip().lower(), str(b.get('cpus') or '').strip().lower()
    if memory:
        if memory not in ('default', 'auto') and not SIZE.match(memory):
            raise ValueError('Memory is a size such as 8g or 16g, or auto.')
        out['memory'] = memory
    if cpus:
        try:
            ok = cpus == 'default' or 0 < float(cpus) <= 512
        except ValueError:
            ok = False
        if not ok:
            raise ValueError('CPUs is a number such as 2 or 4.')
        out['cpus'] = cpus
    return out


def manage(what: str, b: Json) -> str:
    """Queue an agent management job for the host; -> the toast text."""
    if not store.watch.alive():
        raise ValueError(NO_WATCHER)
    by, known = scope.current().email, cluster.agents()
    aid = str(b.get('id') or '').strip().lower()
    if what == 'add':
        email = str(b.get('email') or '').strip().lower()
        fixed = cluster.fixed_owner(cluster.load())
        if fixed and email and email != fixed:
            raise ValueError(
                f'This setup is for one person ({fixed}): its agents are published straight on the network.'
            )
        email = email or fixed
        if not names.ID.match(aid):
            raise ValueError('The name is lowercase letters, digits and dashes, starting with a letter.')
        if aid in names.RESERVED:
            raise ValueError(f'{aid} is a name the cluster uses itself; pick another.')
        if aid in known:
            raise ValueError(f'There is already an agent called {aid}.')
        if not names.EMAIL.match(email):
            raise ValueError('Enter the email address the person signs in with.')
        store.jobs.submit('agent.add', {'id': aid, 'email': email, **_limit_args(b)}, by)
        return f'Adding {aid}. Follow along below; it takes a few minutes.'
    if aid not in known:
        raise ValueError('Unknown agent.')
    if what == 'resize':
        args = _limit_args(b)
        if not args:
            raise ValueError('Nothing to change.')
        store.jobs.submit('agent.set', {'id': aid, **args}, by)
        return f'Resizing {aid}; it restarts with the new limits.'
    delete = b.get('deleteData') is True
    if delete and str(b.get('confirm') or '').strip() != aid:
        raise ValueError(f'Type {aid} to confirm deleting its files.')
    tied = [n for n, owner in cluster.companions().items() if owner == aid]
    if tied:
        raise ValueError(f'{aid} has companions ({", ".join(tied)}): remove them first, on their pages.')
    store.jobs.submit('agent.remove', {'id': aid, 'delete_data': delete}, by)
    return f'Removing {aid}.'


def disk_sizes(b: Json) -> str:
    if not store.watch.alive():
        raise ValueError(NO_WATCHER)
    size = str(b.get('personSize') or '').strip().lower()
    reserve = str(b.get('hostReserve') or '').strip().lower()
    if size and size != 'auto' and not SIZE.match(size):
        raise ValueError('The disk size is "auto" or a size such as 80g.')
    if reserve and not RESERVE.match(reserve):
        raise ValueError('The host reserve is a share such as 15% or a size such as 64g.')
    if not (size or reserve):
        raise ValueError('Nothing to change.')
    store.jobs.submit('storage.set', {'person_size': size, 'host_reserve': reserve}, scope.current().email)
    return 'Resizing disks. Agents on a disk that shrinks stop for a few minutes.'


def storage(what: str) -> str:
    store.watch.request(what)
    return (
        'Measuring now; the breakdown updates in about a minute.'
        if what == 'rescan'
        else 'Cleanup started; the result shows below.'
    )


def convert_retry(disk: str) -> str:
    if not store.watch.alive():
        raise ValueError(NO_WATCHER)
    if disk not in (store.watch.usage().get('converts') or {}):
        raise ValueError(f'No conversion of the {disk} disk to retry.')
    store.jobs.submit('storage.convert', {'disk': disk}, scope.current().email)
    return f'Starting the {disk} disk conversion again; the copy so far is kept.'


DISK_JOBS = {
    'peek': ('disk.peek', 'Looking inside; its folders show here in a minute.'),
    'delete': ('disk.remove', 'Deleting the disk; the result shows under Recent activity.'),
    'archive': ('disk.archive', 'Moving the disk into the archive folder; the result shows under Recent activity.'),
}


def disk_image(person: str, what: str) -> str:
    """Look inside, delete or archive a disk image no agent uses (`agentctl disk peek | remove`, run by the host)."""
    if not store.watch.alive():
        raise ValueError(NO_WATCHER)
    image = next((i for i in store.watch.usage().get('images') or [] if i.get('person') == person), None)
    if image is None:
        raise ValueError(f'No disk image {person}.')
    if image.get('used'):
        raise ValueError(f'The {person} disk is in use by an agent: only an unused disk can be opened or removed here.')
    op, said = DISK_JOBS[what]
    store.jobs.submit(op, {'disk': person}, scope.current().email)
    return said


def secret(what: str, b: Json) -> str:
    name = b.get('name', '')
    if what == 'save':
        return (
            f'{name} saved; it applies within 30 s.' if store.secrets.save(name, b.get('value', '')) else 'No change.'
        )
    if what == 'create':
        store.secrets.save(name, b.get('value', ''), create=True)
        return f'{name} added.'
    if what == 'delete':
        store.secrets.delete(name)
        return f'{name} deleted (a copy stays in its versions).'
    store.secrets.restore(name, b['version'])
    return f'{name} restored; it applies within 30 s.'


def _toggle(person: str, setting: str) -> bool:
    return bool(notify.update(person, **{setting: not notify.load(person)[setting]})[setting])


def _device_key(person: str, b: Json) -> str:
    """Links the person's iPhone: the key must be one this Bark server gave out, and a test push follows at once."""
    key = re.sub(r'^https?://[^/]+/', '', b.get('deviceKey', '').strip()).split('/')[0]  # accepts a pasted Bark URL
    if not key:
        raise ValueError('Paste the key the Bark app shows under this server.')
    if re.fullmatch(r'[0-9a-f]{64}', key):
        raise ValueError("That is the phone's Apple push token. Paste the short key shown under the server in Bark.")
    if not notify.registered(key):
        raise ValueError("This server doesn't know that key. Add the server in Bark first (step 2), then copy its key.")
    notify.update(person, device_key=key)
    ok, detail = _send_test(person)
    return 'iPhone linked. A test push is on its way.' if ok else f'iPhone linked, but the test push failed: {detail}'


def _unlink(person: str, _b: Json) -> str:
    notify.update(person, device_key='')
    return 'iPhone unlinked: nothing is sent until you link one again.'


def _encryption_key(person: str, b: Json) -> str:
    key = b.get('key', '').strip()
    if len(key) != 16:
        raise ValueError('The key is 16 characters.')
    notify.update(person, enc_key=key)
    return 'Key saved.'


def _send_test(person: str) -> tuple[bool, str]:
    body = 'If you can read this, agent notifications work.'
    first = next(iter(scope.current().agents), '')
    url = notify.newest_chat_link(first) if first else ''
    return notify.send(person, 'Agents · Test', body, 'Sent from the hub', 'timeSensitive', group='test', url=url)


def _test_push(person: str, _b: Json) -> str:
    ok, detail = _send_test(person)
    return 'Test sent.' if ok else f'Not sent: {detail}'


def _minutes(person: str, b: Json) -> str:
    notify.update(person, min_minutes=max(0, min(240, int(b.get('minutes') or 3))))
    return 'Saved.'


NOTIFICATION_ACTIONS: dict[str, Callable[[str, Json], str]] = {
    'test': _test_push,
    'mute': lambda person, _b: 'Muted.' if _toggle(person, 'muted') else 'Unmuted.',
    'encrypt': lambda person, _b: 'Encryption on.' if _toggle(person, 'encrypt') else 'Encryption off.',
    'minutes': _minutes,
    'enckey': _encryption_key,
    'key': _device_key,
    'unlink': _unlink,
}


def notification(act: str, b: Json) -> str:
    """The signed-in person's own notification settings."""
    if act not in NOTIFICATION_ACTIONS:
        raise ValueError('Unknown action.')
    person = scope.person()
    if not person:
        raise ValueError('Sign in to set up notifications: they go to the phone of the person signed in.')
    return NOTIFICATION_ACTIONS[act](person, b)


def display_mode(b: Json) -> str:
    display.set_mode(b.get('key', ''), b.get('value'))
    return 'Saved.'


def presenting(b: Json) -> str:
    on = (not display.load()['presenting']) if b.get('toggle') else bool(b.get('on'))
    display.set_presenting(on)
    return 'Done.'
