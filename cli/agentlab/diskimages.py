"""The disk images in <data>/disks, each with whom it serves: `agentctl disk list | peek | remove`.

An image no configured person's agents use (its person's last agent was removed, which keeps the disk) is left alone
until someone acts: agentlab never deletes a disk by itself. `disk remove` is that act, for the CLI and the hub's
Storage page alike: only an image nobody uses, unmounted, with nothing holding it open; deleted, or moved into an
archive folder."""

import contextlib
import glob
import os
import shutil
import tempfile
import time
from typing import TypedDict

from . import convert, disks
from .config import Cluster, person
from .util import Failed, Needs, need_root, run, say, write_json

ARCHIVE = 'archive'  # <data>/archive: where "archive instead" moves an image
PEEK_DEPTH = 2


class Image(TypedDict):
    person: str  # its name: the owner's slug (config.person)
    path: str
    real: int  # bytes it takes on the host's disk (an image is sparse: `ls` shows its full size)
    size: int  # its apparent size: what the disk inside it can hold
    changed: float  # last written
    agents: list[str]  # the configured agents on it; [] = not used by any agent


def listing(cfg: Cluster) -> list[Image]:
    """Every <person>.img in <data>/disks (a conversion's <name>.img.btrfs copy is the conversion's own)."""
    on: dict[str, list[str]] = {}
    for a in cfg['agents']:
        on.setdefault(person(a['owner']), []).append(a['id'])
    per_person = cfg['storage']['mode'] == 'per-person'
    pool = os.path.abspath(cfg['storage'].get('pool_image') or '')
    out: list[Image] = []
    for path in sorted(glob.glob(f'{cfg["data"]}/disks/*.img')):
        st = os.stat(path)
        name = os.path.basename(path).removesuffix('.img')
        agents = on.get(name, []) if per_person else [a['id'] for a in cfg['agents']] if path == pool else []
        out.append(
            {
                'person': name,
                'path': path,
                'real': st.st_blocks * 512,
                'size': st.st_size,
                'changed': st.st_mtime,
                'agents': agents,
            }
        )
    return out


def orphans(cfg: Cluster) -> list[Image]:
    return [i for i in listing(cfg) if not i['agents']]


def remove_command(name: str) -> str:
    return f'sudo agentctl disk remove {name}'


def show(cfg: Cluster) -> dict[str, list[Image]]:
    """`agentctl disk list`."""
    rows = listing(cfg)
    for i in rows:
        used = (
            f'used by {", ".join(i["agents"])}'
            if i['agents']
            else f'not used by any agent: {remove_command(i["person"])}'
        )
        say(f'  {i["person"]:<28} {gib(i["real"])} on disk of {gib(i["size"])}  changed {day(i["changed"])}  {used}')
    return {'images': rows}


def gib(n: int) -> str:
    return f'{n / 2**30:.1f} GiB'


def day(t: float) -> str:
    return time.strftime('%Y-%m-%d', time.localtime(t))


def _orphan(cfg: Cluster, name: str) -> Image:
    """The image `name`, when no configured agent uses it; else Failed saying why not."""
    image = next((i for i in listing(cfg) if i['person'] == name), None)
    if image is None:
        raise Failed(f'no disk image {cfg["data"]}/disks/{name}.img')
    if image['agents']:
        raise Failed(f'the {name} disk is used by {", ".join(image["agents"])}: remove those agents first')
    return image


def _free(cfg: Cluster, image: Image) -> None:
    """Unmounted (its own mount point, left by its person's last agent) and detached, unless something has files open
    on it: then Failed, nothing touched."""
    mnt = f'{cfg["data"]}/people/{image["person"]}'
    if os.path.ismount(mnt):
        rc, users = run(['fuser', '-m', mnt], check=False)
        if rc == 0 and users.strip():
            raise Failed(f'{mnt} is in use (pids {users.strip()}): nothing was changed')
        disks.unmount(mnt, image['path'])
    if disks.loop_device(image['path']):
        raise Failed(f'{image["path"]} is still attached to a loop device (losetup -j): nothing was changed')
    rc, users = run(['fuser', image['path']], check=False)
    if rc == 0 and users.strip():
        raise Failed(f'{image["path"]} is open (pids {users.strip()}): nothing was changed')


def remove(cfg: Cluster, name: str, yes: bool = False, dry: bool = False, archive: str | None = None) -> Image:
    """`agentctl disk remove <person>`: an image no agent uses, deleted (or moved into `archive`)."""
    image = _orphan(cfg, name)
    what = f'{image["path"]} ({gib(image["real"])} on disk, last changed {day(image["changed"])})'
    say(f'  {"move" if archive else "DELETE"} {what}' + (f' into {archive}' if archive else ''))
    if dry:
        return image
    if not yes:
        raise Needs(f'this {"moves" if archive else "deletes"} the {name} disk: re-run with --yes')
    need_root('agentctl disk remove')
    try:
        _free(cfg, image)
        if archive:
            os.makedirs(archive, exist_ok=True)
            to = os.path.join(archive, f'{name}-{time.strftime("%Y%m%d-%H%M%S")}.img')
            shutil.move(image['path'], to)
            done = f'{name} disk archived to {to}'
        else:
            os.remove(image['path'])
            done = f'{name} disk deleted'
    except (Failed, OSError) as e:  # on the hub's feed too: it may have been asked for there
        convert.event(cfg, f'{name} disk not removed', str(e)[:300], ok=False)
        raise Failed(f'the {name} disk was not removed: {e}') from e
    with contextlib.suppress(OSError):  # its empty mount point, and a finished conversion's record
        os.rmdir(f'{cfg["data"]}/people/{name}')
    with contextlib.suppress(OSError):
        os.remove(f'{cfg["data"]}/state/convert-{name}.json')
    convert.event(cfg, done, f'{gib(image["real"])} given back to the host')
    say(f'  {done}')
    return image


def peek_path(cfg: Cluster, name: str) -> str:
    return f'{cfg["data"]}/hub/watch/peek/{name}.json'


class Folder(TypedDict):
    path: str
    bytes: int


class Peek(TypedDict):
    person: str
    at: float
    fs: str
    folders: list[Folder]  # the largest first


def peek(cfg: Cluster, name: str) -> Peek:
    """`agentctl disk peek <person>`: an unused image's top folders and their sizes, read through a read-only mount
    that is gone again after; saved for the hub's Storage page too."""
    image = _orphan(cfg, name)
    need_root('agentctl disk peek')
    _free(cfg, image)  # never a second mount of a filesystem that is live somewhere
    mnt = tempfile.mkdtemp(prefix=f'agentlab-peek-{name}-')
    folders: list[Folder] = []
    fs = ''
    try:
        fs = disks.fs_type(image['path'])
        opts = 'loop,ro,noload' if fs == 'ext4' else 'loop,ro'  # noload: never replays an ext4 journal
        run(['mount', '-o', opts, image['path'], mnt])
        try:
            _, out = run(['du', '-x', '-B1', f'--max-depth={PEEK_DEPTH}', mnt], check=False, timeout=600)
        finally:
            run(['umount', mnt], check=False)
        for line in out.splitlines():
            size, _, folder = line.partition('\t')
            rel = os.path.relpath(folder, mnt)
            if size.isdigit() and rel != '.':
                folders.append({'path': rel, 'bytes': int(size)})
    finally:
        with contextlib.suppress(OSError):
            os.rmdir(mnt)
    folders.sort(key=lambda f: -f['bytes'])
    got: Peek = {'person': name, 'at': time.time(), 'fs': fs, 'folders': folders[:40]}
    os.makedirs(os.path.dirname(peek_path(cfg, name)), exist_ok=True)
    write_json(peek_path(cfg, name), got)
    for x in folders[:20]:
        say(f'  {gib(x["bytes"]):>10}  {x["path"]}')
    return got
