"""Background work: the one guard every loop, handler and later job runs under, and the threads for later jobs, so
chat app event handlers return at once."""

import threading
import traceback
from collections.abc import Callable

from .config import log

_failing: dict[str, str] = {}  # label -> the error it last failed with ('Type: message')
_failing_lock = threading.Lock()


def guarded[*Ts](label: str, fn: Callable[[*Ts], object], *args: *Ts, scrub: Callable[[str], str] = str) -> None:
    """fn(*args), never raising: a failure logs '<label> failed: Type message' (with the traceback the first time
    that error shows up), the next success after one logs '<label> works again'. scrub: cleans what is logged (the
    Telegram transport hides its token)."""
    try:
        fn(*args)
    except Exception as e:
        why = f'{type(e).__name__}: {e}'
        with _failing_lock:
            new = _failing.get(label) != why
            _failing[label] = why
        log(f'{label} failed:', type(e).__name__, scrub(str(e))[:300])
        if new:
            log(scrub(traceback.format_exc()))
        return
    with _failing_lock:
        recovered = _failing.pop(label, None) is not None
    if recovered:
        log(f'{label} works again')


def run_later[*Ts](fn: Callable[[*Ts], object], *args: *Ts) -> None:
    """fn(*args) on a thread of its own, under guarded (labelled with fn's name)."""
    threading.Thread(target=guarded, args=(getattr(fn, '__qualname__', repr(fn)), fn, *args), daemon=True).start()
