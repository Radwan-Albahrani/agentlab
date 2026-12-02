"""Hands-off ext4 -> btrfs conversion of an agent disk (disks.py): `apply` starts it as a background job and goes on,
and nobody has to do anything else. The job (`agentctl storage convert <disk>`, run as the transient unit
agentlab-convert-<disk> at idle disk and CPU priority, so the agents on the host don't feel it) copies the disk into a
new btrfs image (compressed as it is written) while everything runs, and swaps the images only while the disk's
agents are idle, stopping them just for the seconds the last changes and the remount take: no T3 turn is cut off.

Its state (<data>/state/convert-<disk>.json) moves along CONVERT; each move but to starting is an event on the hub's feed:
  starting   -> copying    apply launched the job (it checks the job came up, and says so)
             -> blocked
             -> paused     the job never came up: why is the unit's last words
  copying    -> waiting    the bulk is copied; the agents are waited for
             -> paused     no room above the host's reserve, or the copy failed: why is kept
  waiting    -> switching  every agent on the disk idle: the last changes, then the swap
             -> copying    still busy after CATCH_UP_S: another pass keeps the last changes small
             -> paused
  switching  -> done       the btrfs image took the ext4 one's place
             -> paused     anything before the swap leaves the ext4 disk as it was
  paused     -> starting   the next apply (or the hub's Retry) starts the job again; the copy so far is kept and resumed
             -> copying    the job run by hand
             -> blocked    a tool the conversion runs is missing (btrfs-progs): nothing starts
  blocked    -> copying    the next apply or update installed it (install.base_packages) and starts the job again
  done        final
The host keeps its reserve ([storage] host_reserve) throughout: a copy that would bring the host to it does not start,
and one that the other agents bring the host down to stops at once, its image dropped to give the space back.
While a pass copies, the state file also holds how far it got (copied, rate, eta, pass), every PROGRESS_S; while
waiting, which agents are mid-turn (busy). The host watcher hands all of it to the hub."""

import contextlib
import fcntl
import json
import os
import shutil
import subprocess
import sys
import threading
import time
from collections import deque
from collections.abc import Callable, Iterator
from typing import IO, Literal, NotRequired, TypedDict, cast

from . import config, deploy, disks
from .config import Cluster
from .fsm import IllegalStateError, Machine
from .util import LOCK, REPO, Failed, Plan, run, say, warn, write_json

State = Literal['starting', 'copying', 'waiting', 'switching', 'paused', 'blocked', 'done']
CONVERT: Machine[State] = Machine(
    'conversion',
    {
        'starting': ('copying', 'blocked', 'paused'),
        'copying': ('waiting', 'paused'),
        'waiting': ('switching', 'copying', 'paused'),
        'switching': ('done', 'paused'),
        'paused': ('starting', 'copying', 'blocked'),
        'blocked': ('copying',),
        'done': (),
    },
)
# everything: hardlinks, ACLs, extended attributes, sparse files; progress2: the pass's bytes so far on stdout
COPY = ['rsync', '-aHAXS', '--numeric-ids', '--info=progress2']
# The commands the conversion runs that a host may lack, and their packages (all in preflight.BASE).
TOOLS = {'mkfs.btrfs': 'btrfs-progs', 'btrfs': 'btrfs-progs', 'rsync': 'rsync', 'chattr': 'e2fsprogs'}
# The idle I/O class needs the BFQ scheduler, which WSL's disks don't use; these keep a live pass gentle anyway: the
# job's page cache (and so its dirty pages) capped, written back steadily instead of in VM-stalling bursts, and its
# rate capped. The last pass, with the agents stopped, runs uncapped.
CACHE = '2G'
LIVE_RATE = ['--bwlimit=100m']
COPY_FOR_S = 12 * 3600
WATCH_S = 5  # how often a copy checks the host's free space against its reserve
IDLE_POLL_S = 60
CATCH_UP_S = 3600  # agents busy this long: another live pass, so the stopped one stays short
WAIT_FOR_S = 7 * 86400  # agents never idle for a week: paused, tried again on a later apply
PROGRESS_S = 10  # how often a pass saves how far it got
LAUNCH_WAIT_S = 10  # how long apply waits to see the job come up


class Progress(TypedDict):
    state: State
    at: float
    why: str
    data: int  # bytes on the ext4 disk when the copy began
    started: float
    copied: NotRequired[int]  # bytes this pass copied so far (rsync's count, before compression)
    rate: NotRequired[int]  # bytes/s lately
    eta: NotRequired[int]  # s left, 0 unknown
    passes: NotRequired[int]  # this pass's number: 1 the bulk copy, more the catch-up passes
    fresh: NotRequired[bool]  # this pass started on an empty image: copied / data is how far it is
    busy: NotRequired[list[str]]  # while waiting: the agents mid-turn


class Launch(TypedDict):
    disk: str
    started: bool
    why: str


def unit_name(disk: str) -> str:
    return f'agentlab-convert-{disk}'


def _path(cfg: Cluster, disk: str) -> str:
    return f'{cfg["data"]}/state/convert-{disk}.json'


def progress(cfg: Cluster, disk: str) -> Progress | None:
    try:
        with open(_path(cfg, disk)) as f:
            got: Progress = json.load(f)
        return got
    except (OSError, ValueError):
        return None


def line(p: Progress, running: bool) -> str:
    """The one line `agentctl status` and doctor print (the hub words it the same way); '' once done."""
    head, state = 'ext4 → btrfs · ', p['state']
    if state in ('starting', 'copying', 'waiting', 'switching') and not running:
        return head + 'Stopped (interrupted): the next agentctl apply resumes it'
    if state == 'starting':
        return head + 'Starting'
    if state == 'copying':
        copied, data, n = p.get('copied', 0), p['data'], p.get('passes', 1)
        if not p.get('fresh') or not data:
            return head + f'Catching up (pass {n}) · {copied / 2**30:.1f} GB so far'
        eta = p.get('eta', 0)
        left = f' · ~{_minutes(eta)} left' if eta else ''
        return head + f'Copying {min(99, 100 * copied // data)}% · {copied / 2**30:.0f} of {data / 2**30:.0f} GB{left}'
    if state == 'waiting':
        busy = p.get('busy') or []
        return head + 'Copied · switches when its agents are idle' + (f' ({", ".join(busy)} mid-turn)' if busy else '')
    if state == 'switching':
        return head + 'Switching (back in seconds)'
    if state == 'paused':
        return head + f'Paused: {p["why"] or "stopped"} · sudo agentctl apply retries'
    if state == 'blocked':
        return head + f'Waiting for {p["why"]} · sudo agentctl update installs it'
    return ''


def _minutes(s: int) -> str:
    return f'{max(1, round(s / 60))} min' if s < 5400 else f'{s / 3600:.0f} h'


def lines(cfg: Cluster) -> dict[str, tuple[bool, str]]:
    """Every conversion under way: disk -> (moving along, not stopped, paused or blocked; its line)."""
    out: dict[str, tuple[bool, str]] = {}
    try:
        units = disks.units(cfg)
    except Failed:  # sizes it cannot work out: doctor says why
        return out
    for u in units:
        p = progress(cfg, u['name'])
        running = _active(u['name'])
        if p and (text := line(p, running)):
            out[u['name']] = (running and p['state'] not in ('paused', 'blocked'), text)
    return out


def _save(cfg: Cluster, disk: str, p: Progress) -> None:
    write_json(_path(cfg, disk), p)


def move(cfg: Cluster, disk: str, p: Progress, state: State, why: str = '') -> None:
    """Along CONVERT, saved, and told on the hub's feed; anything else raises."""
    p.update({'state': CONVERT.to(p['state'], state), 'at': time.time(), 'why': why})
    _save(cfg, disk, p)
    if state == 'starting':  # apply says whether it came up, then the job's own moves follow
        return
    titles = {
        'copying': f'{disk} disk: copying to btrfs (in the background, nothing stops)',
        'waiting': f'{disk} disk: copied; switches to btrfs the next time its agents are idle',
        'switching': f'{disk} disk: switching to btrfs (its agents are idle; back in seconds)',
        'paused': f'{disk} disk: btrfs conversion paused',
        'blocked': f'{disk} disk: btrfs conversion waits for {why} (not installed yet; nothing was copied)',
        'done': f'{disk} disk is btrfs now',
    }
    fix = 'the next agentctl update or apply installs it, then the copy starts by itself'
    event(cfg, titles[state], fix if state == 'blocked' else why, ok=state != 'paused')


def event(cfg: Cluster, title: str, detail: str = '', ok: bool = True) -> None:
    """A line on the hub's event feed (the host watcher's file)."""
    folder = f'{cfg["data"]}/hub/watch'
    with contextlib.suppress(OSError):
        os.makedirs(folder, exist_ok=True)
        with open(f'{folder}/events.jsonl', 'a') as f:
            f.write(
                json.dumps({'at': time.time(), 'kind': 'storage', 'title': title, 'detail': detail, 'ok': ok}) + '\n'
            )


def _active(disk: str) -> bool:
    return run(['systemctl', 'is-active', unit_name(disk)], check=False)[1].strip() in ('active', 'activating')


def start(
    cfg: Cluster,
    u: disks.Unit,
    plan: Plan,
    config_path: str = config.DEFAULT_PATH,
    sleep: Callable[[float], None] = time.sleep,
) -> Launch | None:
    """From apply: the background job for an ext4 disk the config wants on btrfs, unless one already runs; whether
    it came up (None: nothing launched, or a dry run)."""
    if _active(u['name']):
        return None
    p = progress(cfg, u['name'])
    if p and p['state'] in ('starting', 'copying', 'waiting', 'switching'):  # a job that died (a reboot): resumed
        move(cfg, u['name'], p, 'paused', 'interrupted (the host restarted?)')
    got = plan.do(f'convert the {u["name"]} disk to btrfs in the background (no stop until its agents are idle)',
                  fn=lambda: launch(cfg, u['name'], config_path, sleep))  # fmt: skip
    return cast(Launch | None, got)


def retry(cfg: Cluster, disk: str, config_path: str) -> Launch:
    """`agentctl storage convert <disk> --start` (the hub's Retry): the job started as apply would."""
    u = next((x for x in disks.units(cfg) if x['name'] == disk), None)
    if u is None:
        raise Failed(f'no disk {disk}')
    if disks.fs_type(u['image']) != 'ext4':
        raise Failed(f'the {disk} disk is not ext4: nothing to convert')
    return start(cfg, u, Plan(False), config_path) or {'disk': disk, 'started': True, 'why': 'it runs already'}


def launch(cfg: Cluster, disk: str, config_path: str, sleep: Callable[[float], None] = time.sleep) -> Launch:
    """The job in its own unit, then a look that it came up: the state file leaves starting, or the unit still runs
    after LAUNCH_WAIT_S. Said either way; one that never came up is paused with the unit's last words, in red on the
    hub's feed."""
    p = progress(cfg, disk)
    if p is None or p['state'] == 'done':
        p = {'state': 'starting', 'at': time.time(), 'why': '', 'data': 0, 'started': time.time()}
        _save(cfg, disk, p)  # the hub shows it from now on
    elif p['state'] == 'paused':
        move(cfg, disk, p, 'starting')
    run(['systemctl', 'reset-failed', unit_name(disk)], check=False)
    rc, out = run(
        [
            'systemd-run', '--unit', unit_name(disk), '--collect',
            '-p', 'IOSchedulingClass=idle', '-p', 'Nice=19', '-p', f'MemoryHigh={CACHE}',
            '--setenv=PYTHONUNBUFFERED=1',  # its lines reach the journal as they happen
            sys.executable, f'{REPO}/cli/agentctl', '--config', os.path.abspath(config_path),
            'storage', 'convert', disk,
        ],
        check=False,
    )  # fmt: skip
    waited, up = 0.0, rc == 0
    while up and waited < LAUNCH_WAIT_S:
        now = progress(cfg, disk)
        if now and now['state'] not in ('starting', 'blocked'):
            break
        up = _active(disk)
        sleep(0.5)
        waited += 0.5
    now = progress(cfg, disk) or p
    if now['state'] in ('copying', 'waiting', 'switching') or (up and _active(disk)):
        say(f"  {disk} disk: conversion started: watch it on the hub's Storage page or `agentctl status`")
        return {'disk': disk, 'started': True, 'why': ''}
    why = (
        f'waits for {now["why"]} (the next agentctl update installs it)'
        if now['state'] == 'blocked'
        else now['why']
        if now['state'] == 'paused' and now['why']
        else _last_words(disk, out)
    )
    if now['state'] == 'starting':
        move(cfg, disk, now, 'paused', f'the job did not start: {why}')
    warn(f'{disk} disk: conversion did NOT start: {why}')
    return {'disk': disk, 'started': False, 'why': why}


def _last_words(disk: str, launch_out: str) -> str:
    """Why a job that should have run did not: systemd-run's error, else the end of the unit's journal."""
    _, log = run(['journalctl', '-u', unit_name(disk), '-n', '6', '--no-pager', '-o', 'cat'], check=False)
    lines = [x for x in (launch_out + '\n' + log).splitlines() if x.strip() and 'No entries' not in x]
    return ' / '.join(lines[-3:])[-300:] or f'it exited at once (journalctl -u {unit_name(disk)})'


def job(cfg: Cluster, disk: str, sleep: Callable[[float], None] = time.sleep) -> None:
    """The background job: copying -> waiting -> switching -> done, or paused with why; blocked without TOOLS."""
    u = next((x for x in disks.units(cfg) if x['name'] == disk), None)
    if u is None:
        raise Failed(f'no disk {disk}')
    if disks.fs_type(u['image']) == 'btrfs':
        return
    p = progress(cfg, disk)
    if p is None or p['state'] == 'done':
        p = {'state': 'paused', 'at': time.time(), 'why': '', 'data': 0, 'started': time.time()}
    s = Staged(u)
    missing = sorted({package for tool, package in TOOLS.items() if not shutil.which(tool)})
    if missing:  # checked before anything is made or copied
        s.discard_unmade()
        if p['state'] in ('paused', 'starting'):  # already blocked: on the feed once, not at every apply
            move(cfg, disk, p, 'blocked', ', '.join(missing))
        warn(f'{disk} disk: btrfs conversion waits for {", ".join(missing)}: sudo agentctl update installs it')
        return
    try:
        if p['state'] in ('starting', 'paused', 'blocked'):
            move(cfg, disk, p, 'copying')
        if p['state'] == 'copying':
            floor = _room(cfg, u)  # before the new image takes any space
            p['data'] = (disks.usage(u['mount']) or {'used': 0})['used']
            fresh = not os.path.exists(s.image) or disks.fs_type(s.image) != 'btrfs'
            s.ready()
            for a in cfg['agents']:  # flagged before the copy writes them: the databases arrive without copy-on-write
                if f'agentlab-agent-{a["id"]}' in u['stacks']:
                    for sub in disks.NOCOW:
                        disks.nocow(f'{s.mount}/{os.path.relpath(a["path"], u["mount"])}/{sub}')
            p['passes'] = 0
            s.copy(False, floor, sleep, _meter(cfg, disk, p, fresh))
            move(cfg, disk, p, 'waiting', f'{p["data"] / 2**30:.0f} GiB copied')
        s.ready()  # mounted again if the job came back to a copy made before
        while True:  # a turn that starts just before the switch sends it back to waiting, nothing stopped
            _wait_idle(cfg, u, s, p, sleep)
            if _switch(cfg, u, s, p, sleep):
                return
    except (Failed, IllegalStateError) as e:
        if p['state'] != 'paused':
            move(cfg, disk, p, 'paused', str(e)[:300])
        warn(f'{disk} disk: conversion paused: {e}')


Seen = Callable[[int, float], None]  # (bytes copied so far, seconds into the pass)


def _meter(cfg: Cluster, disk: str, p: Progress, fresh: bool) -> Seen:
    """A new live pass's progress keeper: the bytes so far, the rate over the last stretch and the time left, saved
    every PROGRESS_S (a small file write: the copy never waits on it)."""
    p.update({'passes': p.get('passes', 0) + 1, 'fresh': fresh, 'copied': 0, 'rate': 0, 'eta': 0})
    _save(cfg, disk, p)
    last = [0, 0.0]  # bytes and seconds at the last save

    def seen(copied: int, s: float) -> None:
        if s - last[1] < PROGRESS_S:
            return
        now = (copied - last[0]) / (s - last[1])
        rate = 0.5 * p.get('rate', 0) + 0.5 * now if p.get('rate') else now  # smoothed: rsync's flow is bursty
        left = p['data'] - copied if fresh else 0  # a catch-up pass copies only what changed: no telling the end
        p.update({'copied': copied, 'rate': round(rate), 'eta': round(left / rate) if left > 0 and rate > 0 else 0})
        last[:] = [copied, s]
        _save(cfg, disk, p)

    return seen


def _follow(out: IO[str], got: list[int]) -> None:
    """rsync's --info=progress2 lines ('  1,234,567  42%  10.5MB/s  0:01:23 (xfr#9, to-chk=1/20)', \\r-ended, which
    text mode reads as lines): got[0] = the bytes so far."""
    for line in out:
        head = line.split(maxsplit=1)[0] if line.strip() else ''
        digits = head.replace(',', '').replace('.', '')
        if digits.isdigit():
            got[0] = int(digits)


def _room(cfg: Cluster, u: disks.Unit) -> int:
    """The host's reserve in bytes, once it is sure a copy of the disk fits above it."""
    use, host = disks.usage(u['mount']), disks.usage(os.path.dirname(u['image']))
    floor = disks.reserve_bytes(cfg, host['size']) if host else 0
    if not use or not host or host['avail'] - use['used'] * disks.HEADROOM < floor:
        data = f'{use["used"] / 2**30:.0f} GiB' if use else 'its data'
        raise Failed(f'the host needs room for a copy of {data} and still its reserve ({floor / 2**30:.0f} GiB)')
    return floor


class Staged:
    """The new btrfs image (<image>.btrfs), mounted beside the disk (<mount>.btrfs) while it is filled: made the first
    time, the same one (its copy so far) after an interruption."""

    def __init__(self, u: disks.Unit) -> None:
        self.name, self.old, self.src = u['name'], u['image'], u['mount']
        self.image, self.mount, self.host = f'{u["image"]}.btrfs', f'{u["mount"]}.btrfs', os.path.dirname(u['image'])

    def ready(self) -> None:
        if not os.path.exists(self.image) or disks.fs_type(self.image) != 'btrfs':
            with contextlib.suppress(OSError):
                os.remove(self.image)
            disks.create(self.image, os.path.getsize(self.old), self.name, 'btrfs')
        if not os.path.ismount(self.mount):
            os.makedirs(self.mount, exist_ok=True)
            run(['modprobe', 'btrfs'], check=False)
            run(['mount', '-o', disks.MOUNT_OPTIONS['btrfs'], self.image, self.mount])

    def discard_unmade(self) -> None:
        """Removes a half-made image (formatting failed, so not btrfs) and only that: never a copy so far, a mounted
        image, or the live disk (self.old)."""
        if os.path.isfile(self.image) and not os.path.ismount(self.mount) and disks.fs_type(self.image) != 'btrfs':
            os.remove(self.image)

    def copy(self, delete: bool, floor: int, sleep: Callable[[float], None], seen: Seen | None = None) -> None:
        """The disk's files into the new image, exactly, stopped the moment the host has `floor` bytes or less free
        (0: no watch), and then the image is dropped to give its space back; rsync's 24 (a file vanished while it
        copied) is fine on a live pass. `seen` hears how far it got at every watch."""
        if not os.path.ismount(self.mount):  # never into the bare folder: that is the host's own disk
            raise Failed(f'{self.image} is not mounted at {self.mount}')
        proc = _start([*COPY, *(['--delete'] if delete else LIVE_RATE), f'{self.src}/', f'{self.mount}/'])
        got, errors = [0], deque[str](maxlen=10)
        readers = [  # both pipes read on the side, so a full one never holds rsync up
            threading.Thread(target=_follow, args=(proc.stdout, got), daemon=True) if proc.stdout else None,
            threading.Thread(target=errors.extend, args=(proc.stderr,), daemon=True) if proc.stderr else None,
        ]
        for r in readers:
            if r:
                r.start()
        waited = 0.0
        while proc.poll() is None:
            if seen:
                seen(got[0], waited)
            host = disks.usage(self.host)
            if floor and (host is None or host['avail'] <= floor):
                proc.kill()
                proc.wait()
                self.drop()
                raise Failed(f'the host came down to its reserve ({floor / 2**30:.0f} GiB free): the copy was dropped')
            if waited > COPY_FOR_S:
                proc.kill()
                proc.wait()
                raise Failed('the copy ran too long')
            sleep(WATCH_S)
            waited += WATCH_S
        for r in readers:
            if r:
                r.join(5)
        rc = proc.returncode
        if rc and not (rc == 24 and not delete):
            raise Failed(f'copying {self.src} failed ({rc}): {"".join(errors)[-300:]}')

    def drop(self) -> None:
        """Gone: unmounted and deleted, its space back to the host."""
        if os.path.ismount(self.mount):
            run(['umount', '--lazy', self.mount], check=False)
        with contextlib.suppress(OSError):
            os.remove(self.image)
        with contextlib.suppress(OSError):
            os.rmdir(self.mount)


def _start(cmd: list[str]) -> subprocess.Popen[str]:
    return subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)


def _busy(cfg: Cluster, u: disks.Unit) -> list[str]:
    """The disk's agents mid-turn."""
    return [a['id'] for a in cfg['agents'] if f'agentlab-agent-{a["id"]}' in u['stacks'] and deploy.agent_busy(cfg, a)]


def _wait_idle(cfg: Cluster, u: disks.Unit, s: Staged, p: Progress, sleep: Callable[[float], None]) -> None:
    """Until every agent on the disk is idle; another live pass every CATCH_UP_S keeps the last changes small, and
    one more right before the switch."""
    waited = since_pass = 0.0
    while busy := _busy(cfg, u):
        if busy != p.get('busy'):  # the hub says who it waits for
            p['busy'] = busy
            _save(cfg, u['name'], p)
        if waited > WAIT_FOR_S:
            raise Failed('its agents were not idle once in a week')
        if since_pass >= CATCH_UP_S:
            move(cfg, u['name'], p, 'copying', 'a catch-up pass while its agents work')
            s.copy(False, _room(cfg, u), sleep, _meter(cfg, u['name'], p, False))
            move(cfg, u['name'], p, 'waiting')
            since_pass = 0.0
        sleep(IDLE_POLL_S)
        waited += IDLE_POLL_S
        since_pass += IDLE_POLL_S
    s.copy(False, _room(cfg, u), sleep)


def _switch(cfg: Cluster, u: disks.Unit, s: Staged, p: Progress, sleep: Callable[[float], None]) -> bool:
    """With the disk's stacks stopped (seconds: only what changed since the last pass is left), the last copy, then
    the btrfs image takes the ext4 one's place -> True; False, with nothing stopped, if a turn started meanwhile or
    another agentctl change runs (the job holds agentctl's lock only for these seconds, never while it copies)."""
    if _busy(cfg, u):
        return False
    with _lock() as got:
        if not got:
            return False
        return _swap(cfg, u, s, p, sleep)


@contextlib.contextmanager
def _lock() -> Iterator[bool]:
    try:
        f = open(LOCK, 'a+')  # noqa: SIM115 - closed below
    except OSError:
        yield True  # no lock file to share (tests, not root): nothing else to wait for
        return
    with f:
        try:
            fcntl.flock(f, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            yield False
            return
        f.seek(0)
        f.truncate()
        f.write(f'{os.getpid()} storage convert (switching)\n')
        f.flush()
        yield True


def _swap(cfg: Cluster, u: disks.Unit, s: Staged, p: Progress, sleep: Callable[[float], None]) -> bool:
    move(cfg, u['name'], p, 'switching')
    img, mnt, quiet = u['image'], u['mount'], Plan(False)
    running = [st for st in u['stacks'] if any(c['state'] == 'running' for c in deploy.stack_containers(cfg, st))]
    held: list[str] = []
    try:  # a failure before the swap leaves the ext4 disk as it was, and the copy so far for the next attempt
        for st in running:
            deploy.stop(cfg, st, quiet)
        disks.wait_stopped(cfg, running, sleep)
        held = disks.holders(mnt)
        if held:
            run(['docker', 'stop', *held])
        run(['systemctl', 'set-property', '--runtime', unit_name(u['name']), 'MemoryHigh=infinity'], check=False)
        s.copy(True, 0, sleep)  # nothing writes now
        run(['umount', s.mount])
        disks.unmount(mnt, img, sleep)
        os.replace(s.image, img)
        disks.fstab_btrfs(img)
    finally:
        disks.bring_back(cfg, u, running, held, True, True, quiet)
        with contextlib.suppress(OSError):
            os.rmdir(s.mount)
    now = (disks.usage(mnt) or {'used': 0})['used']
    move(cfg, u['name'], p, 'done', f'{p["data"] / 2**30:.0f} GiB on ext4, {now / 2**30:.0f} GiB on btrfs (compressed)')
    return True
