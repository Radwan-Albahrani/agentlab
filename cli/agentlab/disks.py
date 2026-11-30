"""Agent storage ([storage] mode): a shared folder or pool image, or one sparse image per person, kept at the size the
config asks for. Its filesystem ([storage] filesystem) is btrfs, compressed (zstd) and grown or shrunk live; an image
still on ext4 grows live but shrinks offline (its agents stop for the minute it takes), and is converted to btrfs once
(its agents stop for that too). btrfs lets the agents clone a worktree in place of checking one out (image/agent-git)."""

import contextlib
import functools
import os
import re
import shutil
import subprocess
import time
from collections.abc import Callable, Collection, Iterable
from typing import TypedDict

from . import deploy
from .config import AgentCfg, Cluster, Filesystem, person
from .util import AGENT_UID, Failed, Plan, run, size_bytes, warn

SUBDIRS = ('home', 'workspace', 'linuxbrew')
HEADROOM = 1.1  # a disk shrinks only to where its data leaves this much room
STOP_WAIT_S = 180  # Coolify stops a service asynchronously
MOUNT_OPTIONS: dict[str, str] = {'ext4': 'loop,noatime', 'btrfs': 'loop,noatime,compress=zstd:1'}


class Unit(TypedDict):
    """One disk image to keep mounted, and the stacks whose containers use it."""

    name: str
    image: str
    mount: str
    size: str
    stacks: list[str]


class Usage(TypedDict):
    size: int
    used: int
    avail: int


def undo_file(img: str) -> str:
    """resize2fs's record of every block a shrink overwrote: while it exists, the shrink may not have finished."""
    return f'{img}.shrink-undo'


def host_bytes(cfg: Cluster) -> int:
    """Size of the filesystem the disk images live on."""
    path = f'{cfg["data"]}/disks'
    while not os.path.exists(path):
        path = os.path.dirname(path)
    s = os.statvfs(path)
    return s.f_blocks * s.f_frsize


def reserve_bytes(cfg: Cluster, total: int) -> int:
    r = cfg['storage'].get('host_reserve') or '15%'
    return total * int(r[:-1]) // 100 if r.endswith('%') else size_bytes(r)


def auto_size(cfg: Cluster, owners: Collection[str]) -> str:
    """person_size "auto": the host disk minus its reserve and the fixed person_sizes, split evenly (whole GiB)."""
    fixed = cfg.get('person_sizes') or {}
    total = host_bytes(cfg)
    rest = total - reserve_bytes(cfg, total) - sum(size_bytes(fixed[o]) for o in owners if o in fixed)
    share = rest // max(1, sum(1 for o in owners if o not in fixed)) // 2**30
    if share < 1:
        raise Failed('[storage] person_size "auto": nothing is left for people after host_reserve and person_sizes')
    return f'{share}g'


def units(cfg: Cluster) -> list[Unit]:
    """[{name, image, mount, size, stacks}] of the images to keep mounted; [] for a plain shared folder."""
    st, data = cfg['storage'], cfg['data']
    if st['mode'] == 'shared':
        if not st['pool_size']:
            return []
        return [
            Unit(
                name='pool',
                image=st['pool_image'],
                mount=f'{data}/agents',
                size=st['pool_size'],
                stacks=_stacks(cfg, cfg['agents']),
            )
        ]
    sizes = cfg.get('person_sizes') or {}
    owners = {person(a['owner']): a['owner'] for a in cfg['agents']}
    default = auto_size(cfg, set(owners.values())) if st['person_size'] == 'auto' else st['person_size']
    out: dict[str, Unit] = {}
    for a in cfg['agents']:
        slug = person(a['owner'])
        out[slug] = {
            'name': slug,
            'image': f'{data}/disks/{slug}.img',
            'mount': f'{data}/people/{slug}',
            'size': sizes.get(owners[slug], default),
            'stacks': _stacks(cfg, [b for b in cfg['agents'] if person(b['owner']) == slug]),
        }
    return list(out.values())


def _stacks(cfg: Cluster, agents: Iterable[AgentCfg]) -> list[str]:
    """The stacks whose containers mount these agents' folders: the agents and their companions."""
    ids = {a['id'] for a in agents}
    return [f'agentlab-agent-{i}' for i in sorted(ids)] + [
        f'agentlab-companion-{c["name"]}' for c in cfg.get('companions') or [] if c['agent'] in ids
    ]


def label(name: str) -> str:
    return f'al-{name}'[:16]  # ext4 labels hold 16 bytes (btrfs more: the same label either way)


def loop_device(img: str) -> str | None:
    _, out = run(['losetup', '-j', img], check=False)
    return out.split(':', 1)[0] if out else None


def fs_type(img: str) -> str:
    """The image's filesystem: 'btrfs', 'ext4', or '' for none."""
    rc, out = run(['blkid', '-o', 'value', '-s', 'TYPE', img], check=False)
    return out.strip() if rc == 0 else ''


def has_filesystem(img: str) -> bool:
    return bool(fs_type(img))


def mount_options(img: str) -> str:
    return MOUNT_OPTIONS.get(fs_type(img), MOUNT_OPTIONS['ext4'])


def mounted_from(mnt: str) -> str:
    _, out = run(['findmnt', '-n', '-o', 'SOURCE', mnt], check=False)
    return out.strip()


def ensure_unit(cfg: Cluster, u: Unit, plan: Plan) -> None:
    img, mnt, want = u['image'], u['mount'], size_bytes(u['size'])
    if not os.path.exists(img):
        if os.path.ismount(mnt):
            warn(f'{mnt} is already a mount but {img} does not exist; leaving it alone')
            return
        fs = cfg['storage']['filesystem']
        plan.do(f'create the {u["size"]} {u["name"]} disk ({img}, {fs})', fn=lambda: _create(img, want, u['name'], fs))
    elif fs_type(img) == 'ext4' and cfg['storage']['filesystem'] == 'btrfs' and not os.path.exists(undo_file(img)):
        stops = f' (stops {", ".join(u["stacks"])} while it converts)' if u['stacks'] else ''
        plan.do(f'convert the {u["name"]} disk to btrfs{stops}', fn=lambda: _convert(cfg, u))
        return  # resized, if asked, on the next apply: on btrfs, live
    elif os.path.exists(undo_file(img)):
        if os.path.ismount(mnt):
            warn(f'{undo_file(img)} is left from a shrink, but {mnt} is mounted; leaving both alone')
            return
        plan.do(f'roll back the interrupted shrink of the {u["name"]} disk', fn=lambda: _roll_back(img))
    else:
        have = os.path.getsize(img)
        if want > have:
            plan.do(
                f'grow the {u["name"]} disk {have // 2**30} -> {want // 2**30} GiB', fn=lambda: _grow(img, mnt, want)
            )
        elif want < have:
            shrink(cfg, u, have, want, plan)
    if os.path.ismount(mnt):
        dev = loop_device(img) if os.path.exists(img) else None
        if dev is None or mounted_from(mnt) != dev:
            warn(f'{mnt} is mounted from {mounted_from(mnt) or "something else"}, not {img}; leaving it alone')
        return
    plan.do(f'mount the {u["name"]} disk at {mnt}', fn=lambda: _mount(img, mnt))


def ensure(cfg: Cluster, plan: Plan) -> None:
    for u in units(cfg):
        ensure_unit(cfg, u, plan)
    for a in cfg['agents']:
        for sub in ('', *SUBDIRS):
            path = os.path.join(a['path'], sub) if sub else a['path']
            if not os.path.isdir(path):
                plan.do(f'create {path}', fn=functools.partial(_owned_dir, path))


def _create(img: str, size: int, name: str, filesystem: Filesystem) -> None:
    os.makedirs(os.path.dirname(img), exist_ok=True)
    if os.path.exists(img) and has_filesystem(img):
        raise Failed(f'{img} already holds a filesystem; refusing to format it')
    with open(img, 'wb') as f:
        f.truncate(size)
    if filesystem == 'btrfs':
        run(['mkfs.btrfs', '-q', '-L', label(name), img])
    else:
        run(['mkfs.ext4', '-q', '-m', '0', '-L', label(name), img])


def _grow(img: str, mnt: str, size: int) -> None:
    """A larger image, its filesystem grown into it: live when mounted (a btrfs image not mounted grows when it is)."""
    btrfs = fs_type(img) == 'btrfs'
    with open(img, 'r+b') as f:
        f.truncate(size)
    dev = loop_device(img) if os.path.ismount(mnt) else None
    if dev:
        run(['losetup', '-c', dev])
        run(['btrfs', 'filesystem', 'resize', 'max', mnt] if btrfs else ['resize2fs', dev])
    elif not btrfs:
        run(['e2fsck', '-f', '-p', img], check=False)
        run(['resize2fs', img])


def shrink(cfg: Cluster, u: Unit, have: int, want: int, plan: Plan) -> None:
    """Shrink toward `want`, never below the data plus HEADROOM; skips while one of its agents is mid-turn or the host
    lacks room for the blocks the shrink moves (once inside the image, once in the undo file)."""
    use = usage(u['mount']) if os.path.ismount(u['mount']) else None
    if use is None:
        warn(f'{u["name"]} disk is not mounted, so its data cannot be measured; it shrinks on an apply once it is')
        return
    least = -(-int(use['used'] * HEADROOM) // 2**30) * 2**30
    target = max(want, least)
    if have - target < 2**30:  # not worth stopping anyone for
        if target > want:
            warn(
                f'{u["name"]} disk holds {use["used"] / 2**30:.0f} GiB, so it stays {have // 2**30} GiB, not {u["size"]}'
            )
        return
    if fs_type(u['image']) == 'btrfs':  # live: nobody stops, and a shrink that won't fit changes nothing
        if target > want:
            warn(
                f'{u["name"]} disk holds {use["used"] / 2**30:.0f} GiB, so it shrinks to {target // 2**30} GiB, not {u["size"]}'
            )
        plan.do(
            f'shrink the {u["name"]} disk {have // 2**30} -> {target // 2**30} GiB (live)',
            fn=lambda: _shrink_live(u, target),
        )
        return
    busy = [a['id'] for a in cfg['agents'] if f'agentlab-agent-{a["id"]}' in u['stacks'] and deploy.agent_busy(cfg, a)]
    if busy:
        warn(f'{u["name"]} disk: {", ".join(busy)} mid-turn, so it shrinks on the next apply')
        return
    room = 2 * min(use['used'], have - target) + 2**30
    host = usage(os.path.dirname(u['image']))
    free = host['avail'] if host else 0
    if free < room:
        warn(
            f'{u["name"]} disk: shrinking it safely needs {room / 2**30:.0f} GiB free on the host, which has {free / 2**30:.0f}'
        )
        return
    if target > want:
        warn(
            f'{u["name"]} disk holds {use["used"] / 2**30:.0f} GiB, so it shrinks to {target // 2**30} GiB, not {u["size"]}'
        )
    stops = f' (stops {", ".join(u["stacks"])} for a few minutes)' if u['stacks'] else ''
    plan.do(
        f'shrink the {u["name"]} disk {have // 2**30} -> {target // 2**30} GiB{stops}',
        fn=lambda: _shrink(cfg, u, target),
    )


def _shrink_live(u: Unit, want: int) -> None:
    """A btrfs disk shrunk while mounted and in use: btrfs moves the data out of the cut-off end (refusing, with
    nothing changed, when it won't fit), then the image is cut to match."""
    img, mnt = u['image'], u['mount']
    dev = loop_device(img)
    if not dev or not os.path.ismount(mnt):
        raise Failed(f'{u["name"]} disk is not mounted; it shrinks live on an apply once it is')
    rc, out = run(['btrfs', 'filesystem', 'resize', str(want), mnt], check=False)
    if rc:
        raise Failed(f'{u["name"]} disk was not shrunk (its data is as it was): {out[-300:]}')
    with open(img, 'r+b') as f:
        f.truncate(want)  # the filesystem ends here now
    run(['losetup', '-c', dev])


COPY = ['rsync', '-aHAXS', '--numeric-ids']  # everything: hardlinks, ACLs, extended attributes, sparse files
COPY_FOR_S = 6 * 3600
WATCH_S = 5  # how often a copy checks the host's free space against its reserve


def _convert(cfg: Cluster, u: Unit, sleep: Callable[[float], None] = time.sleep) -> None:
    """ext4 -> btrfs by copying into a new btrfs image (compressed as it is written): a first copy while everything
    runs, then, with what uses the disk stopped, only what changed since; the new image then takes the old one's place
    (no way back, by choice). Any failure before that leaves the ext4 disk as it was and drops the new image. Copying
    works on any ext4 disk; converting one in place needs contiguous free space a long-used disk may lack.
    The host keeps its reserve ([storage] host_reserve) throughout: the copy must fit above it to start, and is stopped
    (and its image dropped, giving the space straight back) the moment the host's free space, which every other agent
    on it writes into too, falls to it. Such a disk stays ext4 until an apply finds the room."""
    img, mnt, quiet = u['image'], u['mount'], Plan(False)
    new, staging, host_dir = f'{img}.btrfs', f'{mnt}.btrfs', os.path.dirname(img)
    use, host = usage(mnt), usage(host_dir)
    floor = reserve_bytes(cfg, host['size']) if host else 0
    if not use or not host or host['avail'] - use['used'] * HEADROOM < floor:
        data = f'{use["used"] / 2**30:.0f} GiB' if use else 'data'
        warn(
            f'{u["name"]} disk was not converted: the host needs room for a copy of its {data} and still its reserve'
            f' ({floor / 2**30:.0f} GiB); it converts on an apply once it has that'
        )
        return
    copy = functools.partial(_copy, watch=host_dir, floor=floor, sleep=sleep)
    _drop(new, staging)
    try:
        _create(new, os.path.getsize(img), u['name'], 'btrfs')
        os.makedirs(staging, exist_ok=True)
        run(['modprobe', 'btrfs'], check=False)
        run(['mount', '-o', MOUNT_OPTIONS['btrfs'], new, staging])
        copy(mnt, staging, delete=False)  # the bulk, while everything runs
    except Failed as e:
        _drop(new, staging)
        warn(f'{u["name"]} disk was not converted; it stays ext4 with its data as it was: {e}')
        return
    running = [s for s in u['stacks'] if any(c['state'] == 'running' for c in deploy.stack_containers(cfg, s))]
    held: list[str] = []
    swapped = False
    try:
        for s in running:
            deploy.stop(cfg, s, quiet)
        _wait_stopped(cfg, running, sleep)
        held = _holders(mnt)
        if held:
            run(['docker', 'stop', *held])
        copy(mnt, staging, delete=True)  # what changed during the first copy
        run(['umount', staging])
        _unmount(mnt, img, sleep)
        os.replace(new, img)  # the btrfs image takes the ext4 one's place
        swapped = True
        fstab_btrfs(img)
    except Failed as e:
        warn(f'{u["name"]} disk was not converted; it stays ext4 with its data as it was: {e}')
    finally:
        if not swapped:
            _drop(new, staging)
        _bring_back(cfg, u, running, held, True, True, quiet)
        with contextlib.suppress(OSError):
            os.rmdir(staging)


def _copy(
    src: str, dst: str, delete: bool, watch: str, floor: int, sleep: Callable[[float], None] = time.sleep
) -> None:
    """src's files into dst, exactly, stopped the moment `watch`'s filesystem (the host's) has `floor` bytes or less
    free; rsync's 24 (a file vanished while it copied) is fine on a live first pass."""
    proc = _start([*COPY, *(['--delete'] if delete else []), f'{src}/', f'{dst}/'])
    waited = 0.0
    while proc.poll() is None:
        host = usage(watch)
        if host is None or host['avail'] <= floor or waited > COPY_FOR_S:
            proc.kill()
            proc.wait()
            why = (
                'it ran too long'
                if waited > COPY_FOR_S
                else f'the host came down to its reserve ({floor / 2**30:.0f} GiB free)'
            )
            raise Failed(f'copying {src} was stopped: {why}')
        sleep(WATCH_S)
        waited += WATCH_S
    rc = proc.returncode
    if rc and not (rc == 24 and not delete):
        raise Failed(f'copying {src} failed ({rc}): {(proc.stderr.read() if proc.stderr else "")[-300:]}')


def _start(cmd: list[str]) -> subprocess.Popen[str]:
    return subprocess.Popen(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, text=True)


def _drop(img: str, mnt: str) -> None:
    """A half-made new image, gone: unmounted, deleted."""
    if os.path.ismount(mnt):
        run(['umount', '--lazy', mnt], check=False)
    with contextlib.suppress(OSError):
        os.remove(img)


def fstab_btrfs(img: str, path: str = '/etc/fstab') -> None:
    """A host that mounts the image from fstab (agentlab's own boot mount does not need it) mounts it as btrfs now,
    compressed, with no boot-time fsck (btrfs checks itself); the next reboot would fail on its ext4 line."""
    try:
        with open(path) as f:
            lines = f.read().splitlines(keepends=True)
    except OSError:
        return
    out = []
    for line in lines:
        cols = line.split()
        if len(cols) >= 4 and not line.lstrip().startswith('#') and cols[0] == img and cols[2] == 'ext4':
            opts = [o for o in cols[3].split(',') if not o.startswith('compress')] + ['compress=zstd:1']
            out.append(f'{cols[0]}  {cols[1]}  btrfs  {",".join(opts)}  0  0\n')
        else:
            out.append(line)
    if out != lines:
        tmp = f'{path}.agentlab-tmp'
        with open(tmp, 'w') as fh:
            fh.writelines(out)
        os.replace(tmp, path)


def _wait_stopped(cfg: Cluster, stacks: list[str], sleep: Callable[[float], None] = time.sleep) -> None:
    for _ in range(STOP_WAIT_S // 3):
        if not any(c['state'] == 'running' for s in stacks for c in deploy.stack_containers(cfg, s)):
            return
        sleep(3)
    raise Failed(f'{", ".join(stacks)} did not stop within {STOP_WAIT_S} s')


def _holders(mnt: str) -> list[str]:
    """Running containers that mount the disk (or a folder on it) besides the stacks a shrink stops: the hub mounts
    every person's disk, so while it runs the disk can't be unmounted."""
    rc, ids = run(['docker', 'ps', '-q'], check=False)
    if rc or not ids.split():
        return []
    rc, out = run(
        ['docker', 'inspect', '-f', '{{.Id}} {{range .Mounts}}{{.Source}}|{{end}}', *ids.split()], check=False
    )
    held = []
    for line in out.splitlines() if not rc else []:
        cid, _, sources = line.partition(' ')
        if any(s == mnt or s.startswith(mnt + '/') for s in sources.split('|')):
            held.append(cid[:12])
    return held


def _unmount(mnt: str, img: str, sleep: Callable[[float], None] = time.sleep) -> None:
    """The disk unmounted everywhere, and proven so before anything works on it offline. Services in mount
    namespaces of their own (systemd's resolved, logind, udev...) keep a copy of a mount made before they started,
    which an unmount here does not reach; the filesystem stays live under them. So each copy is unmounted in its
    namespace too, and the loop device, which detaches with the last mount, must be gone."""
    majmin = device(mnt)
    rc, out = run(['umount', mnt], check=False)
    if rc:
        raise Failed(f'umount {mnt} failed ({rc}): {out[-200:]}; {_who_holds(mnt)}')
    for pid, target in mounted_elsewhere(majmin):
        run(['nsenter', '-t', pid, '-m', 'umount', target], check=False)
    for _ in range(20):
        if not loop_device(img):
            return
        sleep(0.5)
    left = ', '.join(f'{t} (pid {p})' for p, t in mounted_elsewhere(majmin))
    raise Failed(f'{img} is still in use after unmounting it: {left or "its loop device stays attached"}')


def device(path: str) -> str:
    """'major:minor' of the filesystem holding `path`, as /proc/<pid>/mountinfo names it."""
    dev = os.stat(path).st_dev
    return f'{os.major(dev)}:{os.minor(dev)}'


def mounted_elsewhere(majmin: str, proc: str = '/proc') -> list[tuple[str, str]]:
    """(pid, mount point) of each mount of the device `majmin` in another mount namespace, one process per namespace,
    deepest mount points first (bind mounts of folders on it too)."""
    seen: set[str] = set()
    out: list[tuple[str, str]] = []
    for pid in sorted((p for p in os.listdir(proc) if p.isdigit()), key=int):
        try:
            ns = os.readlink(f'{proc}/{pid}/ns/mnt')
            with open(f'{proc}/{pid}/mountinfo') as f:
                info = f.read().splitlines()
        except OSError:
            continue
        if ns in seen:
            continue
        seen.add(ns)
        targets = [cols[4] for cols in (line.split() for line in info) if len(cols) > 4 and cols[2] == majmin]
        out += [(pid, t) for t in sorted(targets, key=lambda t: -t.count('/'))]
    return out


def _who_holds(mnt: str) -> str:
    """What keeps a disk busy: mounts inside it, and the processes with files on it (fuser, from psmisc, which
    hosts installed before it was a base package get here)."""
    _, mounts = run(['findmnt', '-rn', '-o', 'TARGET'], check=False)
    inside = [m for m in mounts.split() if m.startswith(mnt + '/')]
    if not shutil.which('fuser'):
        run(['apt-get', 'install', '-y', '-q', 'psmisc'], check=False, timeout=180)
    rc, who = run(['fuser', '-m', mnt], check=False)
    if rc == 127:
        procs = 'unknown (fuser could not be installed)'
    else:
        procs = '; '.join(_process(int(p)) for p in re.findall(r'\b(\d+)', who.split(':', 1)[-1])) or 'none'
    return f'mounts inside it: {", ".join(inside) or "none"}; processes using it: {procs[-600:]}'


def _process(pid: int) -> str:
    """`pid` as someone can recognise it: its command line and container, or this very agentctl."""
    if pid == os.getpid():
        return f'{pid} (this agentctl)'
    try:
        with open(f'/proc/{pid}/cmdline', 'rb') as f:
            cmd = f.read().replace(b'\0', b' ').decode(errors='replace').strip()[:120]
        with open(f'/proc/{pid}/cgroup') as f:
            ids = re.findall(r'[0-9a-f]{64}', f.read())
    except OSError:
        return f'{pid} (gone)'
    where = ''
    if ids:
        _, name = run(['docker', 'inspect', '-f', '{{.Name}}', ids[-1]], check=False)
        where = f' in container {name.strip().lstrip("/") or ids[-1][:12]}'
    return f'{pid} {cmd}{where}'


def _shrink(cfg: Cluster, u: Unit, want: int, sleep: Callable[[float], None] = time.sleep) -> None:
    """Stop whatever uses the disk, then shrink its filesystem offline with an undo file, check it, and only then cut
    the image. Any failure rolls the filesystem back; the disk is always remounted (unless a roll back failed, when
    nothing touches it again until a person looks) and its stacks restarted."""
    img, mnt, undo, quiet = u['image'], u['mount'], undo_file(u['image']), Plan(False)
    running = [s for s in u['stacks'] if any(c['state'] == 'running' for c in deploy.stack_containers(cfg, s))]
    was_mounted, intact = os.path.ismount(mnt), True
    held: list[str] = []
    try:
        for s in running:
            deploy.stop(cfg, s, quiet)
        _wait_stopped(cfg, running, sleep)
        if was_mounted:
            held = _holders(mnt)  # just those containers (the hub), not their whole stack: the edge and gate stay up
            if held:
                run(['docker', 'stop', *held])
            _unmount(mnt, img, sleep)  # fails while anything still holds a file there, before anything changed
        rc, out = run(['e2fsck', '-f', '-p', img], check=False)
        if rc >= 4:
            raise Failed(f'{img} needs a manual e2fsck: {out[-300:]}')
        if os.path.exists(undo):
            os.remove(undo)  # resize2fs will not overwrite one; the check above found the filesystem whole
        try:
            # Through a loop device, which resize2fs cannot cut: the image's tail holds the old copies of moved blocks
            # until the end, and the undo file only records overwritten ones.
            dev = run(['losetup', '--find', '--show', img])[1].strip()
            try:
                run(['resize2fs', '-z', undo, dev, f'{want // 1024}K'])  # refuses, changing nothing, if it won't fit
            finally:
                run(['losetup', '-d', dev], check=False)
            rc, out = run(['e2fsck', '-f', '-n', img], check=False)
            if rc:
                raise Failed(f'the shrunk filesystem did not check clean: {out[-300:]}')
            if fs_bytes(img) > want:
                raise Failed(f'the filesystem is still larger than {want // 2**30} GiB')
        except Failed:
            if os.path.exists(undo):
                intact = False
                _roll_back(img)
                intact = True
            raise
        os.remove(undo)
        with open(img, 'r+b') as f:
            f.truncate(want)  # past the end of the checked filesystem
    except Failed as e:
        warn(f'{u["name"]} disk was not shrunk; its data is as it was: {e}')
        if not intact:
            warn(f'{img} could not be rolled back: it stays unmounted with {undo}; run e2undo {undo} {img} by hand')
    finally:
        _bring_back(cfg, u, running, held, intact, was_mounted, quiet)


def _bring_back(
    cfg: Cluster, u: Unit, running: list[str], held: list[str], intact: bool, was_mounted: bool, quiet: Plan
) -> None:
    """Undo the stops, each step on its own so one failure skips none of the others: the containers that only held
    the disk (the hub) always restart; the person's stacks only on their mounted disk, never on the bare folder, and
    not at all after a failed roll back (that disk waits for a person)."""
    img, mnt = u['image'], u['mount']
    if intact and was_mounted and not os.path.ismount(mnt):
        rc, out = run(['mount', '-o', mount_options(img), img, mnt], check=False)
        if rc:
            warn(f'{u["name"]} disk could not be mounted again: {out[-300:]}')
    if held:
        rc, out = run(['docker', 'start', *held], check=False)
        if rc:
            warn(f'could not start {", ".join(held)} again: {out[-300:]}; run docker start {" ".join(held)}')
    if not intact:
        return
    if was_mounted and not os.path.ismount(mnt):
        if running:
            warn(f'{", ".join(running)} stay stopped: {mnt} is not mounted (agentctl apply mounts it and starts them)')
        return
    for s in running:
        try:
            deploy.start(cfg, s, quiet)
        except Failed as e:
            warn(f'{s} could not be started again: {e}')


def _roll_back(img: str) -> None:
    """After a shrink stopped partway: a filesystem that still checks clean is kept as it is (resize2fs refused before
    moving anything, or finished); otherwise its undo file puts it back as it was before the shrink."""
    undo = undo_file(img)
    if run(['e2fsck', '-f', '-n', img], check=False)[0] == 0:
        os.remove(undo)
        return
    run(['e2undo', undo, img])
    rc, out = run(['e2fsck', '-f', '-p', img], check=False)
    if rc >= 4:
        raise Failed(f'{img} needs a manual e2fsck after rolling back: {out[-300:]}')
    os.remove(undo)


def fs_bytes(img: str) -> int:
    """Size of the ext4 filesystem in the image, from its superblock."""
    _, out = run(['dumpe2fs', '-h', img], check=False)  # prints the superblock even when it fails further on
    field = {k: v for k, _, v in (line.partition(':') for line in out.splitlines() if ':' in line)}
    try:
        return int(field['Block count'].strip()) * int(field['Block size'].strip())
    except (KeyError, ValueError):
        raise Failed(f'no ext4 superblock readable in {img}: {out[-300:]}') from None


def _mount(img: str, mnt: str) -> None:
    os.makedirs(mnt, exist_ok=True)
    if os.listdir(mnt):
        raise Failed(f'{mnt} is not empty but its disk is not mounted there; move its contents aside first')
    if fs_type(img) == 'btrfs':
        run(['modprobe', 'btrfs'], check=False)  # a module in WSL's kernel, loaded on first use
    run(['mount', '-o', mount_options(img), img, mnt])
    if fs_type(img) == 'btrfs':
        run(['btrfs', 'filesystem', 'resize', 'max', mnt])  # takes up an image grown while it was not mounted


def _owned_dir(path: str) -> None:
    os.makedirs(path, exist_ok=True)
    os.chown(path, AGENT_UID, AGENT_UID)


def usage(path: str) -> Usage | None:
    """{size, used, avail} bytes of the filesystem holding path (None when the path is missing)."""
    if not os.path.exists(path):
        return None
    s = os.statvfs(path)
    size = s.f_blocks * s.f_frsize
    return {'size': size, 'used': size - s.f_bfree * s.f_frsize, 'avail': s.f_bavail * s.f_frsize}


def du(path: str) -> int:
    _, out = run(['du', '-sxb', path], check=False)
    return int(out.split()[0]) if out and out.split()[0].isdigit() else 0


def remove_agent_files(a: AgentCfg, plan: Plan) -> None:
    """Deletes one agent's folder; a per-person disk stays (the owner's other agents, or a later agent, use it)."""
    if os.path.isdir(a['path']):
        plan.do(f'delete {a["path"]}', fn=lambda: shutil.rmtree(a['path']))
