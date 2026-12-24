"""Phase 15 KYUUCON SSO: pure unit tests (no database).

PKCE S256, redirect-path safety, signed onboarding / login tickets, id_token
verification against a JWKS, and the "show the button?" config rules.
"""

from __future__ import annotations

import base64
import dataclasses
import hashlib
import sys
import time
import unittest
from pathlib import Path
from unittest import mock

BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))


class PkceTests(unittest.TestCase):
    def test_rfc7636_appendix_b_vector(self) -> None:
        from app.identity.kyuucon.service import code_challenge_s256, pkce_matches

        verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"
        challenge = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"
        self.assertEqual(code_challenge_s256(verifier), challenge)
        self.assertTrue(pkce_matches(verifier, challenge))
        self.assertFalse(pkce_matches(verifier[:-1] + "Y", challenge))

    def test_generated_verifier_shape_and_challenge(self) -> None:
        from app.identity.kyuucon.service import code_challenge_s256, generate_code_verifier

        verifier = generate_code_verifier()
        self.assertRegex(verifier, r"^[A-Za-z0-9\-._~]{43,128}$")
        expected = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).rstrip(b"=").decode()
        self.assertEqual(code_challenge_s256(verifier), expected)
        self.assertNotEqual(generate_code_verifier(), verifier)

    def test_plain_or_malformed_verifier_never_matches(self) -> None:
        from app.identity.kyuucon.service import pkce_matches

        self.assertFalse(pkce_matches("", "x" * 43))
        self.assertFalse(pkce_matches("short", "short"))
        # "plain" method: verifier == challenge is NOT accepted.
        v = "a" * 50
        self.assertFalse(pkce_matches(v, v))


class RedirectPathTests(unittest.TestCase):
    def test_only_same_app_paths(self) -> None:
        from app.identity.kyuucon.service import safe_redirect_path

        self.assertEqual(safe_redirect_path("/claim/abc"), "/claim/abc")
        for bad in (None, "", "https://evil.example", "//evil.example", "/\\evil", "events", "/a\nb"):
            self.assertEqual(safe_redirect_path(bad), "/events", bad)


class TicketTests(unittest.TestCase):
    def test_onboarding_token_roundtrip_and_audience(self) -> None:
        from app.identity.tokens import decode_access_token
        from app.identity.kyuucon.service import (
            KyuuconIdentity,
            SsoError,
            decode_login_ticket,
            decode_onboarding_token,
            issue_onboarding_token,
        )
        from fastapi import HTTPException

        token = issue_onboarding_token(
            KyuuconIdentity(sub="ks_abc", name="Akira Kazama", email="a@k.example", email_verified=True),
            browser="b",
        )
        claims = decode_onboarding_token(token)
        self.assertEqual(claims["sub"], "ks_abc")
        self.assertIs(claims["email_verified"], True)
        # A visitor has up to 6 hours to finish onboarding.
        self.assertLessEqual(claims["exp"] - claims["iat"], 6 * 60 * 60)
        # Not a session token, not a login ticket.
        with self.assertRaises(HTTPException):
            decode_access_token(token)
        with self.assertRaises(SsoError):
            decode_login_ticket(token)

    def test_expired_or_tampered_onboarding_token_rejected(self) -> None:
        from datetime import datetime, timedelta, timezone

        from app.identity.kyuucon.service import (
            KyuuconIdentity,
            SsoError,
            decode_onboarding_token,
            issue_onboarding_token,
        )

        ident = KyuuconIdentity(sub="ks_abc", name=None, email=None, email_verified=False)
        old = issue_onboarding_token(ident, browser="b", now=datetime.now(timezone.utc) - timedelta(hours=6, minutes=1))
        with self.assertRaises(SsoError):
            decode_onboarding_token(old)
        good = issue_onboarding_token(ident, browser="b")
        head, body, sig = good.split(".")
        with self.assertRaises(SsoError):
            decode_onboarding_token(f"{head}.{body}.{sig[:-2]}AA")

    def test_login_ticket_short_lived(self) -> None:
        from app.identity.kyuucon.service import decode_login_ticket, issue_login_ticket

        claims = decode_login_ticket(issue_login_ticket("20000000-0000-4000-8000-000000000201", browser="b"))
        self.assertLessEqual(claims["exp"] - claims["iat"], 120)


class IdTokenTests(unittest.TestCase):
    """verify_id_token against the mock provider's JWKS (RS256)."""

    def setUp(self) -> None:
        import httpx

        from app.identity.kyuucon import mock_provider as mock_mod
        from app.identity.kyuucon import service as sso_mod

        self.sso_mod = sso_mod
        self.sso = dataclasses.replace(
            sso_mod.settings.kyuucon_sso, enabled_flag=True, mode="live", client_id="cid", client_secret="sec"
        )
        patched = dataclasses.replace(sso_mod.settings, kyuucon_sso=self.sso)
        for module in (sso_mod, mock_mod):
            p = mock.patch.object(module, "settings", patched)
            p.start()
            self.addCleanup(p.stop)
        sso_mod.jwks_cache.clear()
        self.provider = mock_mod.MockKyuuconProvider()
        self.client = httpx.Client(transport=httpx.MockTransport(self.provider.handle))
        self.addCleanup(self.client.close)

    def _token(self, **overrides):
        import jwt

        now = int(time.time())
        claims = {"iss": self.sso.issuer, "aud": "cid", "sub": "ks_1", "iat": now, "exp": now + 300, "nonce": "n" * 20}
        claims.update(overrides)
        return jwt.encode(claims, self.provider._key(), algorithm="RS256", headers={"kid": self.provider.kid})

    def test_valid_token(self) -> None:
        claims = self.sso_mod.verify_id_token(self.client, self.sso, self._token(), nonce="n" * 20)
        self.assertEqual(claims["sub"], "ks_1")

    def test_rejects_wrong_aud_iss_nonce_expiry_and_alg(self) -> None:
        import jwt

        SsoError = self.sso_mod.SsoError
        for bad in (
            self._token(aud="someone-else"),
            self._token(iss="https://evil.example"),
            self._token(exp=int(time.time()) - 3600),
        ):
            with self.assertRaises(SsoError):
                self.sso_mod.verify_id_token(self.client, self.sso, bad, nonce="n" * 20)
        with self.assertRaises(SsoError):
            self.sso_mod.verify_id_token(self.client, self.sso, self._token(), nonce="m" * 20)
        hs = jwt.encode({"sub": "ks_1"}, "secret-secret-secret-secret-secret", algorithm="HS256")
        with self.assertRaises(SsoError):
            self.sso_mod.verify_id_token(self.client, self.sso, hs, nonce="n" * 20)

    def test_rejects_token_signed_by_another_key(self) -> None:
        other = type(self.provider)()
        other.kid = self.provider.kid  # same kid, different key
        import jwt

        now = int(time.time())
        forged = jwt.encode(
            {"iss": self.sso.issuer, "aud": "cid", "sub": "ks_1", "iat": now, "exp": now + 300, "nonce": "n" * 20},
            other._key(),
            algorithm="RS256",
            headers={"kid": other.kid},
        )
        with self.assertRaises(self.sso_mod.SsoError):
            self.sso_mod.verify_id_token(self.client, self.sso, forged, nonce="n" * 20)


class ConfigTests(unittest.TestCase):
    def test_enabled_rules(self) -> None:
        from app.config import settings

        base = settings.kyuucon_sso
        off = dataclasses.replace(base, enabled_flag=False, mode="mock", app_env="development")
        self.assertFalse(off.enabled)
        mock_dev = dataclasses.replace(base, enabled_flag=True, mode="mock", app_env="development")
        self.assertTrue(mock_dev.enabled)
        mock_prod = dataclasses.replace(base, enabled_flag=True, mode="mock", app_env="production")
        self.assertFalse(mock_prod.enabled)  # the mock never runs in a real deployment
        live_no_secret = dataclasses.replace(base, enabled_flag=True, mode="live", client_id="c", client_secret="")
        self.assertFalse(live_no_secret.enabled)
        live = dataclasses.replace(base, enabled_flag=True, mode="live", client_id="c", client_secret="s")
        self.assertTrue(live.enabled)
        self.assertNotIn("client_secret='s'", repr(live))

    def test_config_endpoint_shape(self) -> None:
        from app.identity.routes import kyuucon as kyuucon_routes

        out = kyuucon_routes.kyuucon_config()
        self.assertEqual(set(out.model_dump()), {"enabled", "mode"})


if __name__ == "__main__":
    unittest.main()
