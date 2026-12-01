"""File helpers shared by the stores."""

import contextlib
import json
import os
import shutil
import time
from pathlib import Path
from typing import Any


def read_json(path: str, default: Any) -> Any:
    try:
        with open(path, encoding='utf-8') as f:
            return json.load(f)
    except OSError, ValueError:
        return default


def read_jsonl(path: str, limit: int) -> list[Any]:
    """The last `limit` lines that parse, newest first."""
    try:
        with open(path, encoding='utf-8') as f:
            lines = f.readlines()[-limit:]
    except OSError:
        return []
    out = []
    for line in lines:
        with contextlib.suppress(ValueError):
            out.append(json.loads(line))
    return out[::-1]


def write_json(path: str, data: Any, indent: int | None = 1) -> None:
    write_text(path, json.dumps(data, indent=indent))


def write_text(path: str, text: str) -> None:
    """Atomic write through <path>.tmp (readers skip names that don't end in .json)."""
    with open(f'{path}.tmp', 'w', encoding='utf-8') as f:
        f.write(text)
    os.replace(f'{path}.tmp', path)
    os.chmod(path, 0o644)


def write_in_place(path: str, text: str) -> None:
    """Overwrite the same inode, so containers that bind-mount the file see the change."""
    with open(path, 'w', encoding='utf-8', newline='') as f:
        f.write(text)


def versions(folder: str) -> list[str]:
    """Kept versions in `folder`, newest first (names are timestamps)."""
    try:
        return sorted(os.listdir(folder), reverse=True)
    except OSError:
        return []


def keep_version(path: str, folder: str, keep: int) -> None:
    if not os.path.isfile(path):
        return
    os.makedirs(folder, exist_ok=True)
    shutil.copy2(path, os.path.join(folder, time.strftime('%Y%m%d-%H%M%S')))
    for old in versions(folder)[keep:]:
        os.remove(os.path.join(folder, old))


def read_version(folder: str, version: str) -> str:
    if version not in versions(folder):
        raise ValueError('That version is gone.')
    return Path(folder, version).read_text(encoding='utf-8', errors='replace')
