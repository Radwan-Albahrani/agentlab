"""Web push for what needs you: each person's own subscriptions, one notification per new case (never the message),
encrypted as RFC 8291 says and signed with the hub's VAPID key."""

import base64
import json
import unittest
from typing import Any
from unittest import mock

import test_hub  # noqa: F401  (the hub's test environment and example data)
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.asymmetric.utils import encode_dss_signature
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.hkdf import HKDF

import routes
import scope
import screens
from notify import webpush


def _unb64(s: str) -> bytes:
    return base64.urlsafe_b64decode(s + '=' * (-len(s) % 4))


def _browser() -> tuple[ec.EllipticCurvePrivateKey, bytes, dict[str, Any]]:
    """A browser's side: its key, its auth secret and the subscription it hands the hub."""
    key, auth = ec.generate_private_key(ec.SECP256R1()), b'0123456789abcdef'
    public = key.public_key().public_bytes(serialization.Encoding.X962, serialization.PublicFormat.UncompressedPoint)
    keys = {'p256dh': webpush._b64(public), 'auth': webpush._b64(auth)}
    return key, auth, {'endpoint': 'https://push.example.com/send/abc', 'keys': keys}


def _decrypt(key: ec.EllipticCurvePrivateKey, auth: bytes, body: bytes) -> bytes:
    """What the browser does with a push (RFC 8291), to check the hub's side."""
    salt, n = body[:16], body[20]
    as_public, ciphertext = body[21 : 21 + n], body[21 + n :]
    ua_public = key.public_key().public_bytes(serialization.Encoding.X962, serialization.PublicFormat.UncompressedPoint)
    shared = key.exchange(ec.ECDH(), ec.EllipticCurvePublicKey.from_encoded_point(ec.SECP256R1(), as_public))
    ikm = HKDF(hashes.SHA256(), 32, auth, b'WebPush: info\x00' + ua_public + as_public).derive(shared)
    cek = HKDF(hashes.SHA256(), 16, salt, b'Content-Encoding: aes128gcm\x00').derive(ikm)
    nonce = HKDF(hashes.SHA256(), 12, salt, b'Content-Encoding: nonce\x00').derive(ikm)
    plain = AESGCM(cek).decrypt(nonce, ciphertext, None)
    assert plain.endswith(b'\x02')
    return plain[:-1]


class Push(unittest.TestCase):
    def test_a_push_reads_back_in_the_browser_and_its_signature_holds(self) -> None:
        key, auth, sub = _browser()
        self.assertEqual(_decrypt(key, auth, webpush.encrypt(sub, b'{"title": "x"}')), b'{"title": "x"}')
        token, k = webpush.vapid(sub['endpoint']).removeprefix('vapid t=').split(', k=')
        head, claims, sig = token.split('.')
        self.assertEqual(json.loads(_unb64(claims))['aud'], 'https://push.example.com')
        signer = ec.EllipticCurvePublicKey.from_encoded_point(ec.SECP256R1(), _unb64(k))
        raw = _unb64(sig)
        der = encode_dss_signature(int.from_bytes(raw[:32], 'big'), int.from_bytes(raw[32:], 'big'))
        signer.verify(der, f'{head}.{claims}'.encode(), ec.ECDSA(hashes.SHA256()))  # raises when it does not hold
        self.assertEqual(k, webpush.public_key())  # one key, kept

    def test_subscriptions_are_each_persons_own(self) -> None:
        _, _, sub = _browser()
        self.addCleanup(webpush.unsubscribe, 'admin@example.com', sub['endpoint'])
        handler, groups = routes.resolve(routes.POST, '/api/push/subscribe')
        scope.use(scope.of('admin@example.com'))
        self.addCleanup(scope.use, scope.ADMIN)
        with self.assertRaises(ValueError):
            handler(groups, {'subscription': {'endpoint': 'http://insecure'}}, '')
        handler(groups, {'subscription': sub}, '')
        get, none = routes.resolve(routes.GET, '/api/push')
        self.assertEqual(get(none, {}, '')['devices'], 1)
        scope.use(scope.of('sara@example.com'))
        self.assertEqual(get(none, {}, '')['devices'], 0)
        self.assertIn('admin@example.com', webpush.people())

    def test_one_notification_per_new_case_with_who_and_where_but_never_the_message(self) -> None:
        cases = screens.waiting_cases('admin@example.com')  # scout works for the admin agent
        self.assertEqual(set(cases), {'scout/t2', 'scout/ask|C0REQ:7.1'})
        omar = cases['scout/ask|C0REQ:7.1']
        self.assertEqual((omar['title'], omar['body']), ('Scout needs your OK', 'Omar is waiting'))
        self.assertEqual(omar['url'], '/?decision=scout%2Fask%7CC0REQ%3A7.1')
        self.assertEqual(screens.waiting_cases('sara@example.com'), {})  # not hers
        self.assertIs(scope.current(), scope.ADMIN)  # the thread's own view is back

        _, _, sub = _browser()
        waiting = dict(cases)
        pusher = webpush.Pusher(lambda person: dict(waiting))
        sent: list[tuple[dict[str, Any], str]] = []

        def send(s: dict[str, Any], m: dict[str, Any], case: str) -> int:
            sent.append((m, case))
            return 201

        with (
            mock.patch.object(webpush, 'subscriptions', return_value=[sub]),
            mock.patch.object(webpush, 'send', side_effect=send),
        ):
            pusher.check('admin@example.com')  # what waits already: no backlog
            waiting['scout/t9'] = {'title': 'Scout needs your OK', 'body': 'Sara is waiting', 'url': '/'}
            pusher.check('admin@example.com')
            pusher.check('admin@example.com')  # still waiting: not again
        self.assertEqual([(m['tag'], m['badge'], case) for m, case in sent], [('scout/t9', 3, 'scout/t9')])

    def test_a_subscription_the_push_service_calls_gone_is_dropped(self) -> None:
        _, _, sub = _browser()
        webpush.subscribe('gone@example.com', sub)
        pusher = webpush.Pusher(lambda person: {})
        pusher.check('gone@example.com')
        with mock.patch.object(webpush, 'send', return_value=410):
            pusher.cases = lambda person: {'c': {'title': 't', 'body': '', 'url': '/'}}
            pusher.check('gone@example.com')
        self.assertEqual(webpush.subscriptions('gone@example.com'), [])
