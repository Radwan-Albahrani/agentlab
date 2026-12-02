"""Bytes stored on disk per folder of a btrfs tree: after compression, each shared extent (reflinked worktrees, Docker
layers, hard links) counted once, for the folder that reaches it first. compsize's measure, in one walk."""

import fcntl
import os
import stat
import struct

TREE_SEARCH = 0xD0009411  # BTRFS_IOC_TREE_SEARCH: _IOWR(0x94, 17, 4096 bytes)
KEY = struct.Struct('=7Q4I4Q')  # btrfs_ioctl_search_key
HEADER = struct.Struct('=3Q2I')  # btrfs_ioctl_search_header: transid, objectid, offset, type, len
EXTENT = struct.Struct('=2QBBHB')  # btrfs_file_extent_item up to its type
DISK = struct.Struct('=2Q')  # disk_bytenr, disk_num_bytes
EXTENT_DATA = 108
INLINE = 0
REGULAR = EXTENT.size + 4 * 8  # a regular or preallocated extent item: disk_bytenr, disk_num_bytes, offset, num_bytes
MAX = 2**64 - 1


def is_btrfs(path: str) -> bool:
    """Whether `path` is on btrfs and readable this way (root): a search on its own inode works."""
    try:
        fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY)
    except OSError:
        return False
    try:
        return _stored(fd, os.fstat(fd).st_ino, set()) is not None
    finally:
        os.close(fd)


def _stored(fd: int, ino: int, seen: set[int]) -> int | None:
    """Bytes on disk of inode `ino` in `fd`'s subvolume not yet in `seen` (extent addresses), or None off btrfs."""
    total, offset = 0, 0
    buf = bytearray(4096)
    while True:
        KEY.pack_into(buf, 0, 0, ino, ino, offset, MAX, 0, MAX, EXTENT_DATA, EXTENT_DATA, 4096, 0, 0, 0, 0, 0)
        try:
            fcntl.ioctl(fd, TREE_SEARCH, buf, True)
        except OSError:
            return None
        found = KEY.unpack_from(buf, 0)[9]
        pos, last, inline = KEY.size, 0, False
        for _ in range(found):
            _, _, last, kind, size = HEADER.unpack_from(buf, pos)
            pos += HEADER.size
            if kind == EXTENT_DATA:
                if buf[pos + 20] == INLINE:
                    inline = True
                    total += size - EXTENT.size
                else:
                    at, length = DISK.unpack_from(buf, pos + EXTENT.size)
                    if at and at not in seen:
                        seen.add(at)
                        total += length
            pos += size
        # an inline extent is a file's only one; room left for another item means none was left out
        if not found or inline or last == MAX or len(buf) - pos >= HEADER.size + REGULAR:
            return total
        offset = last + 1


def walk(base: str, depth: int, seen: set[int], skip: frozenset[str] = frozenset()) -> dict[str, int]:
    """{folder relative to base ('' = base): bytes stored} for folders down to `depth`, deeper ones added to their
    ancestor at `depth`. `seen` carries extents already counted (across calls, so agents never count one twice);
    `skip` holds mount points left out (du -x)."""
    sizes: dict[str, int] = {}

    def visit(fd: int, rel: str, level: int) -> int:
        here = 0
        try:
            entries = list(os.scandir(fd))
        except OSError:
            return 0
        for e in sorted(entries, key=lambda e: e.name):
            try:
                if e.is_dir(follow_symlinks=False):
                    child = f'{rel}/{e.name}' if rel else e.name
                    if os.path.join(base, child) in skip:
                        continue
                    sub = os.open(e.name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
                    try:
                        here += visit(sub, child, level + 1)
                    finally:
                        os.close(sub)
                else:  # files, and symlinks (a target is stored inline)
                    here += _stored(fd, e.inode(), seen) or 0
            except OSError:
                continue
        if level <= depth:
            sizes[rel] = here
        return here

    fd = os.open(base, os.O_RDONLY | os.O_DIRECTORY)
    try:
        if stat.S_ISDIR(os.fstat(fd).st_mode):
            visit(fd, '', 0)
    finally:
        os.close(fd)
    return sizes
