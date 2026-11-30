import base64
import ctypes
import json
import os
import time
import urllib.error
import urllib.parse
import urllib.request
from typing import Any

from .settings import Settings, load, lock, path, random_text

BARK = os.environ.get('BARK_URL', '')  # empty: phone pushes are off
# Pushing needs the server's password (agentlab's own Bark server sets one); registering a phone doesn't.
AUTH_FILE = os.environ.get('BARK_PASSWORD_FILE', '')
recent: dict[str, list[dict[str, Any]]] = {}  # person -> their pushes, newest first


def history(person: str) -> list[dict[str, Any]]:
    if person not in recent:
        try:
            with open(path(person, 'log.json')) as f:
                recent[person] = json.load(f)
        except (OSError, ValueError):
            recent[person] = []
    return recent[person]


def _auth() -> dict[str, str]:
    try:
        with open(AUTH_FILE) as f:
            password = f.read().strip()
    except OSError:
        return {}
    return {'Authorization': 'Basic ' + base64.b64encode(f'hub:{password}'.encode()).decode()} if password else {}


def send(
    person: str,
    title: str,
    body: str,
    subtitle: str = '',
    level: str = 'active',
    group: str = 'agents',
    s: Settings | None = None,
    kind: str = 'test',
    profile: str = '',
    url: str = '',
) -> tuple[bool, str]:
    """Push one notification to the person's phone. Returns (ok, detail)."""
    s = s or load(person)
    if not BARK:
        return False, 'no Bark server configured (BARK_URL)'
    if not s['device_key']:
        return False, 'no device key yet'
    msg = {
        k: v
        for k, v in {
            'title': title,
            'subtitle': subtitle,
            'body': body or ' ',
            'group': group,
            'level': level,
            'sound': s['sound'],
            'url': url,
        }.items()
        if v
    }
    while len(json.dumps(msg).encode()) > (2600 if s['encrypt'] else 3500) and len(msg['body']) > 200:
        msg['body'] = msg['body'][: int(len(msg['body']) * 0.85)].rsplit(' ', 1)[0] + '…'  # APNs: 4 KB per push
    if s['encrypt']:
        iv = random_text()
        ct = base64.b64encode(aes_cbc(s['enc_key'].encode(), iv.encode(), json.dumps(msg).encode())).decode()
        payload = {
            'device_key': s['device_key'],
            'ciphertext': ct,
            'iv': iv,
            'level': level,
            'group': group,
            'url': url,
            'body': 'Agent update',
        }  # body: shown only if the app can't decrypt
    else:
        payload = {'device_key': s['device_key'], **msg}
    ok, detail = post({k: v for k, v in payload.items() if v})
    with lock:
        mine = history(person)
        mine.insert(
            0,
            {
                'at': time.time(),
                'kind': kind,
                'profile': profile,
                'title': title,
                'subtitle': subtitle,
                'body': body[:160],
                'ok': ok,
                'detail': '' if ok else detail,
            },
        )
        del mine[30:]
        try:
            with open(path(person, 'log.json'), 'w') as f:
                json.dump(mine, f)
        except OSError:
            pass
    return ok, detail


def registered(key: str) -> bool:
    """Whether the Bark server knows this device key (the phone added this server and got it from there)."""
    try:
        with urllib.request.urlopen(f'{BARK}/register/{urllib.parse.quote(key, safe="")}', timeout=5) as r:
            return json.loads(r.read() or b'{}').get('code') == 200
    except (urllib.error.URLError, ValueError, OSError):
        return False


def post(payload: dict[str, Any]) -> tuple[bool, str]:
    req = urllib.request.Request(
        BARK + '/push',
        data=json.dumps(payload).encode(),
        method='POST',
        headers={'Content-Type': 'application/json; charset=utf-8', **_auth()},
    )
    try:
        with urllib.request.urlopen(req, timeout=15) as r:
            res = json.loads(r.read() or b'{}')
        return res.get('code') == 200, res.get('message', '')
    except urllib.error.HTTPError as e:
        try:
            detail = json.loads(e.read()).get('message', str(e))
        except ValueError:
            detail = str(e)
        return False, detail[:200]
    except Exception as e:
        return False, str(e)[:160]


def server_up() -> bool:
    if not BARK:
        return False
    try:
        with urllib.request.urlopen(BARK + '/ping', timeout=3) as r:
            return json.loads(r.read()).get('code') == 200
    except Exception:
        return False


def aes_cbc(key: bytes, iv: bytes, data: bytes) -> bytes:
    """AES-CBC with PKCS7 padding through libcrypto (no extra package)."""
    lib = ctypes.CDLL('libcrypto.so.3')
    vp, cp, ip = ctypes.c_void_p, ctypes.c_char_p, ctypes.POINTER(ctypes.c_int)
    lib.EVP_CIPHER_CTX_new.restype = vp
    cipher = {16: lib.EVP_aes_128_cbc, 24: lib.EVP_aes_192_cbc, 32: lib.EVP_aes_256_cbc}[len(key)]
    cipher.restype = vp
    lib.EVP_EncryptInit_ex.argtypes = [vp, vp, vp, cp, cp]
    lib.EVP_EncryptUpdate.argtypes = [vp, vp, ip, cp, ctypes.c_int]
    lib.EVP_EncryptFinal_ex.argtypes = [vp, vp, ip]
    lib.EVP_CIPHER_CTX_free.argtypes = [vp]
    ctx = lib.EVP_CIPHER_CTX_new()
    out = ctypes.create_string_buffer(len(data) + 32)
    n1, n2 = ctypes.c_int(0), ctypes.c_int(0)
    try:
        if not (
            lib.EVP_EncryptInit_ex(ctx, cipher(), None, key, iv)
            and lib.EVP_EncryptUpdate(ctx, out, ctypes.byref(n1), data, len(data))
            and lib.EVP_EncryptFinal_ex(ctx, ctypes.addressof(out) + n1.value, ctypes.byref(n2))
        ):
            raise RuntimeError('encryption failed')
    finally:
        lib.EVP_CIPHER_CTX_free(ctx)
    return out.raw[: n1.value + n2.value]
