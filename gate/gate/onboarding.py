"""Whether an agent's owner finished onboarding; unreachable counts as done so nobody gets locked out of T3."""

import json
import logging
import threading
import time
import urllib.request
from collections.abc import Callable

log = logging.getLogger('gate')
NOT_DONE_TTL = 10
TIMEOUT = 2


def fetch_done(upstream: str) -> bool:
    with urllib.request.urlopen(f'{upstream.rstrip("/")}:8790/api/onboarding', timeout=TIMEOUT) as r:
        return bool(json.load(r).get('done'))


class Onboarding:
    def __init__(self, fetch: Callable[[str], bool] = fetch_done) -> None:
        self._fetch = fetch
        self._lock = threading.Lock()
        self._done: set[str] = set()
        self._not_done: dict[str, float] = {}  # agent id -> monotonic time we learned it

    def pending(self, agent_id: str, upstream: str) -> bool:
        with self._lock:
            if agent_id in self._done:
                return False
            seen = self._not_done.get(agent_id)
            if seen is not None and time.monotonic() - seen < NOT_DONE_TTL:
                return True
        try:
            done = self._fetch(upstream)
        except (OSError, ValueError, AttributeError) as e:
            log.warning('onboarding state of %s unknown: %s', agent_id, e)
            return False
        with self._lock:
            if done:
                self._done.add(agent_id)
                self._not_done.pop(agent_id, None)
            else:
                self._not_done[agent_id] = time.monotonic()
        return not done
