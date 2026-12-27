"""Phase 18: attacks that used to work, or that must never start to.

Everything goes over HTTP with real session tokens, the way an attacker would.
The first part needs no database; the second runs when
RALLYPOS_TEST_DATABASE_URL names a disposable *test* database (its public
schema is dropped and rebuilt).
"""

from __future__ import annotations

import asyncio
import base64
import dataclasses
import datetime as dt
import json
import os
import ssl
import tempfile
import unittest
import uuid
from collections import Counter
from collections.abc import Iterator
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from pathlib import Path
from types import SimpleNamespace
from typing import Any
from unittest import mock
from urllib.parse import parse_qs, urlsplit

import httpx
import jwt
from fastapi import HTTPException
from fastapi.testclient import TestClient

from app import config, http_security, limits
from app.database import get_db, get_db_scope, get_db_scope
from app.identity import tokens
from app.main import app
from app.services.ticketing import http as ticketing_http
from app.services.ticketing import ssrf
from app.services.ticketing.models import TicketingConfigError

TEST_DB_URL = os.getenv("RALLYPOS_TEST_DATABASE_URL", "").strip()
SQL_DIR = Path(__file__).resolve().parents[1] / "sql"

ACTIVE_EVENT = "10000000-0000-4000-8000-000000000002"
ORGANIZER = "20000000-0000-4000-8000-000000000001"
KITSUNE = "20000000-0000-4000-8000-000000000101"  # seller A
PIXEL_NEKO = "20000000-0000-4000-8000-000000000102"  # seller B
KITSUNE_BRAND = "31000000-0000-4000-8000-000000000001"
KITSUNE_BOOTH = "30000000-0000-4000-8000-000000000101"
PIXEL_BOOTH = "30000000-0000-4000-8000-000000000102"
SHIKISHI = "50000000-0000-4000-8000-000000000001"  # Kitsune's, Rp 75.000
VOID_PIN = "123456"
APP_ORIGIN = "http://localhost:3000"

JPEG = b"\xff\xd8\xff\xe0" + b"j" * 60
WEBP = b"RIFF\x40\x00\x00\x00WEBPVP8 " + b"w" * 16

# Routes that work without a session. Anything else must answer 401.
PUBLIC_ROUTES = {
    "GET /health",
    "POST /api/auth/login",
    "POST /api/auth/register",
    "POST /api/auth/verify-email-otp",
    "POST /api/auth/resend-email-otp",
    "POST /api/auth/forgot-password",
    "POST /api/auth/reset-password",
    "POST /api/auth/demo",  # 404 unless demo login is on
    "GET /api/auth/display-name-available",
    "GET /api/auth/kyuucon/config",
    "GET /api/auth/kyuucon/callback",
    "POST /api/auth/kyuucon/start",
    "POST /api/auth/kyuucon/session",
    "POST /api/auth/kyuucon/complete",
    "GET /api/events",  # active events only, tested below
    "GET /api/events/public",
    "GET /api/events/{event_id}",
    "GET /api/events/{event_id}/banner/{file_name}",  # the poster on the landing page
    "GET /api/events/{event_id}/leaderboard",
    "GET /api/events/{event_id}/booths/{booth_id}/fanmeet",  # what the seller made public
    "GET /api/events/{event_id}/ticketing",
    "POST /api/auth/logout",  # nothing to end without a session
    # The signature in the link is the permission.
    "GET /api/storage/local/{key}",
    "PUT /api/storage/local/{key}",
}


def all_routes() -> list[tuple[str, str]]:
    return [(method.upper(), path) for path, ops in app.openapi()["paths"].items() for method in ops]


def fill(path: str, value: str) -> str:
    return "/".join(value if part.startswith("{") else part for part in path.split("/"))


def sign(claims: dict[str, Any], *, key: str | None = None, algorithm: str = "HS256") -> str:
    return jwt.encode(claims, config.settings.jwt_secret if key is None else key, algorithm=algorithm)


def unsigned(claims: dict[str, Any]) -> str:
    def part(data: dict[str, Any]) -> str:
        return base64.urlsafe_b64encode(json.dumps(data).encode()).rstrip(b"=").decode()

    return f"{part({'alg': 'none', 'typ': 'JWT'})}.{part(claims)}."


def session_claims(user_id: str, **changes: Any) -> dict[str, Any]:
    now = int(dt.datetime.now(dt.timezone.utc).timestamp())
    claims = {"sub": user_id, "email": "x@demo.id", "roles": ["organizer"], "jti": uuid.uuid4().hex, "iat": now, "exp": now + 600}
    return {k: v for k, v in {**claims, **changes}.items() if v is not None}


# ============================================================================
# Without a database
# ============================================================================
class SignedOutAndForgedSessionTests(unittest.TestCase):
    def setUp(self) -> None:
        app.dependency_overrides[get_db] = lambda: None
        self.addCleanup(app.dependency_overrides.clear)
        self.client = TestClient(app)

    def test_every_route_needs_a_session_unless_listed(self) -> None:
        routes = all_routes()
        self.assertGreater(len(routes), 55)
        self.assertLessEqual(PUBLIC_ROUTES, {f"{m} {p}" for m, p in routes}, "a listed route no longer exists")
        for method, path in routes:
            if f"{method} {path}" in PUBLIC_ROUTES:
                continue
            with self.subTest(f"{method} {path}"):
                response = self.client.request(method, fill(path, str(uuid.uuid4())))
                self.assertEqual(response.status_code, 401, response.text)

    def test_forged_tokens_are_refused(self) -> None:
        claims = session_claims(ORGANIZER)
        good = sign(claims)
        head, body, signature = good.split(".")
        other_body = sign({**claims, "sub": KITSUNE}).split(".")[1]
        self.assertEqual(tokens.decode_access_token(good)["sub"], ORGANIZER)
        forged = {
            "alg none": unsigned(claims),
            "another secret": sign(claims, key="x" * 48),
            "HS512": sign(claims, algorithm="HS512"),
            "HS384": sign(claims, algorithm="HS384"),
            "changed claims": f"{head}.{other_body}.{signature}",
            "no signature": f"{head}.{body}.",
            "expired": sign({**claims, "iat": 1_700_000_000, "exp": 1_700_000_600}),
            "no expiry": sign(session_claims(ORGANIZER, exp=None)),
            "no id, so it could never be revoked": sign(session_claims(ORGANIZER, jti=None)),
            "garbage": "a.b.c",
        }
        for label, token in forged.items():
            with self.subTest(label):
                response = self.client.get("/api/auth/me", headers={"Authorization": f"Bearer {token}"})
                self.assertEqual(response.status_code, 401, response.text)

    def test_a_sign_in_ticket_is_no_session(self) -> None:
        from app.identity.kyuucon import service as sso

        for token in (
            sso.issue_login_ticket(ORGANIZER, browser="b"),
            sso.issue_onboarding_token(
                sso.KyuuconIdentity(sub="ks_1", name=None, email=None, email_verified=False), browser="b"
            ),
        ):
            response = self.client.get("/api/auth/me", headers={"Authorization": f"Bearer {token}"})
            self.assertEqual(response.status_code, 401)


class HttpProtectionTests(unittest.TestCase):
    def setUp(self) -> None:
        self.client = TestClient(app)

    def test_every_answer_carries_the_security_headers(self) -> None:
        for label, response in {
            "ok": self.client.get("/health"),
            "unknown path": self.client.get("/nope"),
            "refused": self.client.get("/api/storage/local/x"),
            "too large": self.client.post("/api/auth/login", content=b"x" * (http_security.MAX_BODY_BYTES + 1)),
            "preflight": self.preflight("GET"),
        }.items():
            with self.subTest(label):
                headers = response.headers
                self.assertEqual(headers["x-content-type-options"], "nosniff")
                self.assertEqual(headers["x-frame-options"], "DENY")
                self.assertEqual(headers["referrer-policy"], "no-referrer")
                self.assertIn("camera=()", headers["permissions-policy"])
                self.assertIn("default-src 'none'", headers["content-security-policy"])
                self.assertIn("frame-ancestors 'none'", headers["content-security-policy"])
                self.assertEqual(headers["cache-control"], "no-store")

    def test_hsts_is_sent_outside_development(self) -> None:
        async def ok(scope: Any, receive: Any, send: Any) -> None:
            await send({"type": "http.response.start", "status": 200, "headers": []})
            await send({"type": "http.response.body", "body": b""})

        for hsts in (True, False):
            response = TestClient(http_security.SecurityHeadersMiddleware(ok, hsts=hsts)).get("/")
            self.assertEqual("strict-transport-security" in response.headers, hsts)
        self.assertNotIn("strict-transport-security", self.client.get("/health").headers)

    def preflight(self, method: str, origin: str = APP_ORIGIN, headers: str = "authorization") -> httpx.Response:
        return self.client.options(
            "/api/events",
            headers={
                "Origin": origin,
                "Access-Control-Request-Method": method,
                "Access-Control-Request-Headers": headers,
            },
        )

    def test_cors_only_answers_the_app(self) -> None:
        # Every header the app sends; a missing one would break it silently.
        allowed = self.preflight("POST", headers="authorization,content-type,idempotency-key,if-none-match")
        self.assertEqual(allowed.status_code, 200, allowed.text)
        self.assertEqual(allowed.headers["access-control-allow-origin"], APP_ORIGIN)
        self.assertNotIn("access-control-allow-credentials", allowed.headers)
        for origin in ("https://evil.example", "null", f"{APP_ORIGIN}.evil.example", "https://localhost:3000"):
            with self.subTest(origin):
                self.assertEqual(self.preflight("GET", origin=origin).status_code, 400)
                plain = self.client.get("/health", headers={"Origin": origin})
                self.assertNotIn("access-control-allow-origin", plain.headers)
        self.assertEqual(self.preflight("GET", headers="x-anything").status_code, 400)

    def test_wildcard_origins_stop_the_server(self) -> None:
        for raw in ("*", "https://pos.example.com,*", "https://*.example.com", "null"):
            with self.subTest(raw), self.assertRaises(config.InsecureConfigError):
                config._parse_cors_origins(raw, "production")
        self.assertEqual(config._parse_cors_origins("http://localhost:5173", "production"), ["http://localhost:5173"])

    def test_oversized_bodies_are_cut_off(self) -> None:
        half = b"x" * (http_security.MAX_BODY_BYTES // 2 + 1)
        for label, content in {"announced": half * 2, "not announced": iter([half, half])}.items():
            with self.subTest(label):
                response = self.client.post("/api/auth/login", content=content, headers={"Content-Type": "application/json"})
                self.assertEqual(response.status_code, 413, response.text)

    def test_errors_do_not_repeat_what_was_sent(self) -> None:
        app.dependency_overrides[get_db] = lambda: None
        self.addCleanup(app.dependency_overrides.clear)
        secret = "hunter2" * 200
        response = self.client.post("/api/auth/login", json={"email": "a@b.id", "password": secret})
        self.assertEqual(response.status_code, 422)
        self.assertNotIn("hunter2", response.text)

    def test_errors_do_not_show_internals(self) -> None:
        def broken() -> None:
            raise RuntimeError("password=postgres host=10.1.2.3")

        app.dependency_overrides[get_db] = broken
        self.addCleanup(app.dependency_overrides.clear)
        with self.assertLogs("rallypos.errors", "ERROR"):
            response = self.client.get("/api/events", headers={"Origin": APP_ORIGIN})
        self.assertEqual(response.status_code, 500)
        self.assertEqual(response.json()["error"], http_security.UNEXPECTED_ERROR_MESSAGE)
        self.assertNotIn("10.1.2.3", response.text)
        # Readable for the app, which would otherwise think the server is gone.
        self.assertEqual(response.headers["access-control-allow-origin"], APP_ORIGIN)
        self.assertEqual(response.headers["x-content-type-options"], "nosniff")

    def test_an_unreachable_database_is_not_described(self) -> None:
        from app import database

        failing = SimpleNamespace(connection=mock.Mock(side_effect=OSError("host=10.1.2.3 user=postgres")))
        with mock.patch.object(database, "pool", failing), self.assertLogs("app.database", "ERROR"):
            response = self.client.get("/api/events")
        self.assertEqual(response.status_code, 503)
        self.assertNotIn("10.1.2.3", response.text)


class SsrfTests(unittest.TestCase):
    def setUp(self) -> None:
        for name in ("TICKETING_ALLOW_PRIVATE_HOSTS",):
            patcher = mock.patch.dict(os.environ)
            patcher.start()
            os.environ.pop(name, None)
            self.addCleanup(patcher.stop)

    def check(self, url: str, addresses: tuple[str, ...] = ("93.184.215.14",), *, https: bool = True) -> None:
        async def resolver(host: str, port: int) -> list[str]:
            return list(addresses)

        asyncio.run(ssrf.ensure_public_url(url, require_https=https, resolver=resolver))

    def test_internal_addresses_are_refused(self) -> None:
        self.check("https://tickets.example.com/check")
        for url in (
            "https://127.0.0.1/x",
            "https://127.1/x",
            "https://2130706433/x",
            "https://0x7f000001/x",
            "https://0.0.0.0/x",
            "https://10.0.0.1/x",
            "https://172.16.0.1/x",
            "https://192.168.1.1/x",
            "https://100.64.0.1/x",
            "https://169.254.169.254/latest/meta-data/",
            "https://[::1]/x",
            "https://[::ffff:127.0.0.1]/x",
            "https://[fd00::1]/x",
            "https://[fe80::1]/x",
            "https://[64:ff9b::a9fe:a9fe]/x",
            "https://[2002:7f00:1::]/x",
            "https://localhost/x",
            "https://metadata.google.internal/x",
            "http://tickets.example.com/x",
            "file:///etc/passwd",
            "gopher://tickets.example.com/x",
            "https://user:pw@tickets.example.com/x",
        ):
            with self.subTest(url), self.assertRaises(TicketingConfigError):
                # What the system resolver makes of numeric spellings such as 127.1.
                self.check(url, ("127.0.0.1",))

    def test_a_name_is_refused_if_any_of_its_addresses_is_internal(self) -> None:
        for address in ("127.0.0.1", "169.254.169.254", "10.0.0.1", "::1", "::ffff:10.0.0.1"):
            with self.subTest(address), self.assertRaises(TicketingConfigError):
                self.check("https://tickets.example.com/x", ("93.184.215.14", address))

    def test_the_connection_goes_to_the_checked_address(self) -> None:
        """DNS rebinding: the name is not resolved a second time, yet TLS and Host still use it."""
        certificate, server_tls = _self_signed("tickets.example.com")
        seen: dict[str, Any] = {}
        server_tls.sni_callback = lambda _sock, name, _ctx: seen.update(sni=name)

        async def handle(reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
            seen["request"] = (await reader.readuntil(b"\r\n\r\n")).decode()
            writer.write(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok")
            await writer.drain()
            writer.close()

        async def run(host: str, trusted: str) -> str:
            server = await asyncio.start_server(handle, "127.0.0.1", 0, ssl=server_tls)
            port = server.sockets[0].getsockname()[1]
            transport = ticketing_http.PublicAddressTransport(
                verify=ssl.create_default_context(cadata=trusted), trust_env=False
            )
            async with server, httpx.AsyncClient(transport=transport) as client:
                return (await client.get(f"https://{host}:{port}/check")).text

        checked = mock.AsyncMock(return_value=["127.0.0.1"])
        with mock.patch.object(ticketing_http, "resolve_public", checked):
            self.assertEqual(asyncio.run(run("tickets.example.com", certificate)), "ok")
            self.assertEqual(seen["sni"], "tickets.example.com")
            self.assertIn("host: tickets.example.com:", seen["request"].lower())
            # The certificate has to fit the name, not just the address.
            with self.assertRaises(httpx.ConnectError):
                asyncio.run(run("other.example.com", certificate))

    def test_an_internal_address_is_never_connected_to(self) -> None:
        async def run() -> None:
            async with httpx.AsyncClient(transport=ticketing_http.PublicAddressTransport(trust_env=False)) as client:
                await client.get("https://rebind.example.com/")

        async def internal(host: str, port: int) -> list[str]:
            return ["169.254.169.254"]

        with mock.patch.object(ssrf, "default_resolver", internal), self.assertRaises(httpx.ConnectError):
            asyncio.run(run())


def _self_signed(host: str) -> tuple[str, ssl.SSLContext]:
    from cryptography import x509
    from cryptography.hazmat.primitives import hashes, serialization
    from cryptography.hazmat.primitives.asymmetric import ec
    from cryptography.x509.oid import NameOID

    key = ec.generate_private_key(ec.SECP256R1())
    name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, host)])
    now = dt.datetime.now(dt.timezone.utc)
    certificate = (
        x509.CertificateBuilder()
        .subject_name(name)
        .issuer_name(name)
        .public_key(key.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(now - dt.timedelta(minutes=5))
        .not_valid_after(now + dt.timedelta(minutes=5))
        .add_extension(x509.SubjectAlternativeName([x509.DNSName(host)]), critical=False)
        .add_extension(x509.BasicConstraints(ca=True, path_length=None), critical=True)
        .sign(key, hashes.SHA256())
        .public_bytes(serialization.Encoding.PEM)
    )
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    with tempfile.TemporaryDirectory() as folder:
        chain = Path(folder) / "server.pem"
        chain.write_bytes(
            certificate
            + key.private_bytes(
                serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8, serialization.NoEncryption()
            )
        )
        context.load_cert_chain(chain)
    return certificate.decode(), context


class StreamTests(unittest.TestCase):
    def test_an_open_stream_ends_with_the_session(self) -> None:
        from app import live_events

        async def frames() -> list[str]:
            hub = live_events.LiveEventHub()
            stream = live_events.sse_stream(
                ACTIVE_EVENT,
                is_disconnected=mock.AsyncMock(return_value=False),
                live_hub=hub,
                heartbeat_seconds=0.01,
                still_allowed=mock.AsyncMock(side_effect=[True, False]),
                recheck_seconds=0,
                owner="someone",
            )
            received = [frame async for frame in stream]
            self.assertEqual(hub.owner_count("someone"), 0)
            return received

        received = asyncio.run(asyncio.wait_for(frames(), timeout=5))
        self.assertEqual(len(received), 2)


# ============================================================================
# With a database
# ============================================================================
@unittest.skipUnless(
    TEST_DB_URL and "test" in TEST_DB_URL.rsplit("/", 1)[-1].split("?", 1)[0].lower(),
    "set RALLYPOS_TEST_DATABASE_URL to a disposable *test* database to run DB tests",
)
class WhiteboxDbTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        import psycopg
        from psycopg.rows import dict_row

        cls.psycopg = psycopg
        cls.dict_row = staticmethod(dict_row)
        with psycopg.connect(TEST_DB_URL, autocommit=True) as conn:
            conn.execute("DROP SCHEMA IF EXISTS public CASCADE")
            conn.execute("CREATE SCHEMA public")
            conn.execute((SQL_DIR / "schema.sql").read_text(encoding="utf-8"))
            conn.execute((SQL_DIR / "seed.sql").read_text(encoding="utf-8"))

    def setUp(self) -> None:
        from app import live_events
        from app.digital import storage, uploads
        from app.identity.kyuucon import mock_provider, service as sso_service
        from app.identity.routes import kyuucon, kyuucon_mock
        from app.routers import live
        from app.sales import checkout

        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.storage = storage
        sso = dataclasses.replace(
            config.settings.kyuucon_sso,
            enabled_flag=True,
            mode="mock",
            app_env="test",
            client_id="rallypos-test-client",
            client_secret="rallypos-test-secret",
            redirect_uri="http://localhost:8000/api/auth/kyuucon/callback",
            frontend_url=APP_ORIGIN,
        )
        settings = dataclasses.replace(
            config.settings,
            pos_cooldown_seconds=0,
            kyuucon_sso=sso,
            storage=dataclasses.replace(config.settings.storage, backend="local", local_dir=self.root),
        )
        self.sso, self.mock_provider = sso_service, mock_provider
        db_pool = SimpleNamespace(connection=self.request_conn)
        for target, name, value in (
            (checkout, "settings", settings),
            (storage, "settings", settings),
            (kyuucon, "settings", settings),
            (kyuucon_mock, "settings", settings),
            (sso_service, "settings", settings),
            (mock_provider, "settings", settings),
            (uploads, "pool", db_pool),
            (live, "pool", db_pool),
            (live_events.hub, "publish", lambda *a, **k: None),
        ):
            patcher = mock.patch.object(target, name, value)
            patcher.start()
            self.addCleanup(patcher.stop)
        sso_service.jwks_cache.clear()

        def request_db() -> Iterator[Any]:
            with self.request_conn() as conn:
                yield conn

        app.dependency_overrides[get_db] = request_db
        app.dependency_overrides[get_db_scope] = lambda: self.request_conn
        self.addCleanup(app.dependency_overrides.clear)
        self.client = TestClient(app, follow_redirects=False)

    # ------------------------------------------------------------------ helpers
    @contextmanager
    def request_conn(self, **_: Any) -> Iterator[Any]:
        conn = self.psycopg.connect(TEST_DB_URL, row_factory=self.dict_row)
        try:
            yield conn
            conn.commit()
        except BaseException:
            conn.rollback()
            raise
        finally:
            conn.close()

    def sql(self, statement: str, params: tuple[Any, ...] = ()) -> list[dict[str, Any]]:
        with self.request_conn() as conn:
            cur = conn.execute(statement, params or None)
            return cur.fetchall() if cur.description else []

    def one(self, statement: str, params: tuple[Any, ...] = ()) -> Any:
        """The only column of the only row."""
        (row,) = self.sql(statement, params)
        (value,) = row.values()
        return value

    def send(self, method: str, path: str, user: str | None, **kwargs: Any) -> httpx.Response:
        headers = dict(kwargs.pop("headers", {}))
        if user:
            headers["Authorization"] = f"Bearer {sign(session_claims(user))}"
        return self.client.request(method, path, headers=headers, **kwargs)

    def call(self, method: str, path: str, user: str | None, status: int = 200, **kwargs: Any) -> Any:
        response = self.send(method, path, user, **kwargs)
        self.assertEqual(response.status_code, status, f"{method} {path}: {response.text}")
        return response.json() if response.content else None

    def together(self, *requests: Any) -> list[httpx.Response]:
        """Run zero-argument callables at the same moment."""
        with ThreadPoolExecutor(len(requests)) as pool:
            return list(pool.map(lambda request: request(), requests))

    def visitor(self, name: str | None = None, *, joined: bool = True, anonymous: bool = False) -> SimpleNamespace:
        person = SimpleNamespace(
            id=str(uuid.uuid4()), name=name or f"Fan{uuid.uuid4().hex[:8]}", qr=f"EV-{uuid.uuid4().hex[:6].upper()}"
        )
        person.email = f"{person.name.lower()}@fans.test"
        self.sql(
            """INSERT INTO public.users (id, email, username, password_hash, anonymous_leaderboard, email_verified_at)
               VALUES (%s, %s, %s, 'OAUTH_KYUUCON', %s, NOW())""",
            (person.id, person.email, person.name, anonymous),
        )
        self.sql("INSERT INTO public.user_role_assignments (user_id, user_type_code) VALUES (%s, 'buyer')", (person.id,))
        if joined:
            self.sql(
                "INSERT INTO public.event_participants (event_id, user_id, qr_code) VALUES (%s, %s, %s)",
                (ACTIVE_EVENT, person.id, person.qr),
            )
        return person

    def sale(self, buyer: SimpleNamespace | None, *, item: str = SHIKISHI, **changes: Any) -> dict[str, Any]:
        return {
            "client_tx_id": f"tx-{uuid.uuid4()}",
            "event_id": ACTIVE_EVENT,
            "tenant_event_id": KITSUNE_BOOTH,
            "buyer_qr_code": buyer.qr if buyer else None,
            "actual_amount_idr": 75_000,
            "items": [{"tenant_item_id": item, "item_name": "x", "unit_price_idr": 1, "quantity": 1}],
            **changes,
        }

    def sell(self, buyer: SimpleNamespace | None, **changes: Any) -> dict[str, Any]:
        return self.call("POST", "/api/pos/checkout", KITSUNE, json=self.sale(buyer, **changes))

    def new_item(self, **fields: Any) -> str:
        body = {"item_name": f"Item {uuid.uuid4().hex[:6]}", "price_idr": 10_000, **fields}
        return self.call("POST", f"/api/tenants/{KITSUNE_BRAND}/items", KITSUNE, 201, json=body)["item"]["id"]

    def new_pack(self) -> SimpleNamespace:
        """An album with one photo, sold by its own menu item."""
        albums = f"/api/booths/{KITSUNE_BOOTH}/albums"
        album = self.call("POST", albums, KITSUNE, 201, json={"title": "Secret Shoot"})["album"]["id"]
        photo = self.reserve(album)
        self.assertEqual(self.put(photo["master_upload"], JPEG), 200)
        self.assertEqual(self.put(photo["preview_upload"], WEBP), 200)
        self.call("POST", f"{albums}/{album}/photos/{photo['photo_id']}/complete", KITSUNE)
        item = self.new_item(item_type="digital", digital_album_id=album)
        return SimpleNamespace(album=album, photo=photo["photo_id"], item=item, upload=photo, path=f"{albums}/{album}")

    def reserve(self, album: str, *, status: int = 201, size: int = len(JPEG)) -> Any:
        body = {
            "filename": "fox.jpg", "mime_type": "image/jpeg", "width": 40, "height": 60,
            "master_size_bytes": size, "preview_size_bytes": len(WEBP),
        }
        return self.call("POST", f"/api/booths/{KITSUNE_BOOTH}/albums/{album}/photos", KITSUNE, status, json=body)

    def put(self, upload: dict[str, Any], body: bytes) -> int:
        return self.client.put(upload["url"], content=body, headers=upload["headers"]).status_code

    # ------------------------------------------------------- 1. whose is it?
    def test_seller_b_cannot_touch_seller_a(self) -> None:
        fan, pack = self.visitor(), self.new_pack()
        sale = self.sell(fan)["transaction"]["id"]
        walk_up = self.sell(None)["transaction"]["id"]
        booth, brand = f"/api/booths/{KITSUNE_BOOTH}", f"/api/tenants/{KITSUNE_BRAND}"
        attacks: list[tuple[str, str, Any]] = [
            ("PATCH", booth, {"brand_name": "Owned"}),
            ("GET", f"{booth}/analytics", None),
            ("POST", f"{brand}/items", {"item_name": "Free", "price_idr": 1}),
            ("PATCH", f"{brand}/items/{SHIKISHI}", {"price_idr": 1}),
            ("DELETE", f"{brand}/items/{SHIKISHI}", None),
            ("GET", f"{booth}/supporters", None),
            ("PATCH", f"{booth}/supporters/settings", {"supporter_board_visibility": "top10"}),
            ("PATCH", f"{booth}/supporters/{fan.id}/perk", {"perk_claimed": True}),
            ("GET", f"{booth}/albums", None),
            ("POST", f"{booth}/albums", {"title": "Mine"}),
            ("GET", pack.path, None),
            ("PATCH", pack.path, {"title": "Mine"}),
            ("DELETE", pack.path, None),
            ("POST", f"{pack.path}/photos", {"filename": "a.jpg", "mime_type": "image/jpeg", "width": 1, "height": 1,
                                             "master_size_bytes": 4, "preview_size_bytes": 4}),
            ("PUT", f"{pack.path}/photos/order", {"photo_ids": [pack.photo]}),
            ("DELETE", f"{pack.path}/photos/{pack.photo}", None),
            ("POST", f"{pack.path}/photos/{pack.photo}/complete", None),
            # Phase 22: the same, addressed by brand instead of by booth.
            ("PATCH", brand, {"brand_name": "Owned"}),
            ("GET", f"{brand}/supporters/settings", None),
            ("PATCH", f"{brand}/supporters/settings", {"supporter_board_visibility": "top10"}),
            ("GET", f"{brand}/albums", None),
            ("POST", f"{brand}/albums", {"title": "Mine"}),
            ("GET", f"{brand}/albums/{pack.album}", None),
            ("PATCH", f"{brand}/albums/{pack.album}", {"title": "Mine"}),
            ("DELETE", f"{brand}/albums/{pack.album}", None),
            ("POST", f"{brand}/albums/{pack.album}/photos", {"filename": "a.jpg", "mime_type": "image/jpeg", "width": 1,
                                                             "height": 1, "master_size_bytes": 4,
                                                             "preview_size_bytes": 4}),
            ("PUT", f"{brand}/albums/{pack.album}/photos/order", {"photo_ids": [pack.photo]}),
            ("POST", f"{brand}/albums/{pack.album}/photos/{pack.photo}/complete", None),
            ("DELETE", f"{brand}/albums/{pack.album}/photos/{pack.photo}", None),
            ("GET", f"/api/collection/albums/{pack.album}", None),
            ("GET", f"/api/collection/photos/{pack.photo}/download-url", None),
            ("GET", f"/api/collection/photos/{pack.photo}/preview-url", None),
            ("POST", "/api/pos/checkout", self.sale(fan)),
            ("POST", "/api/pos/reverse", {"transaction_id": sale, "admin_void_pin": VOID_PIN}),
            ("POST", f"/api/orders/{walk_up}/revoke-claim", None),
        ]

        def state() -> Any:
            return self.one(
                """SELECT md5(jsonb_build_array(
                       (SELECT jsonb_agg(t ORDER BY id) FROM public.tenants t),
                       (SELECT jsonb_agg(i ORDER BY id) FROM public.tenant_items i),
                       (SELECT jsonb_agg(b ORDER BY id) FROM public.tenant_events b),
                       (SELECT jsonb_agg(a ORDER BY id) FROM public.digital_albums a),
                       (SELECT jsonb_agg(p ORDER BY id) FROM public.digital_album_photos p),
                       (SELECT jsonb_agg(x ORDER BY id) FROM public.transactions x),
                       (SELECT COUNT(*) FROM public.booth_supporter_perks))::TEXT) AS state"""
            )

        before = state()
        # Seller B, and a visitor who only guesses addresses.
        for user in (PIXEL_NEKO, fan.id):
            for method, path, body in attacks:
                with self.subTest(f"{method} {path}", user=user):
                    response = self.send(method, path, user, json=body)
                    self.assertIn(response.status_code, (403, 404), response.text)
        # Mixing an own booth with somebody else's album does not help either.
        mixed = f"/api/booths/{PIXEL_BOOTH}/albums/{pack.album}"
        for method, path in (("GET", mixed), ("DELETE", mixed), ("DELETE", f"{mixed}/photos/{pack.photo}")):
            self.call(method, path, PIXEL_NEKO, 404)
        self.assertEqual(state(), before)

    def test_only_organizers_reach_the_organizer_routes(self) -> None:
        fan = self.visitor()
        for method, path in all_routes():
            if "/organizer/" not in path and "/admin/" not in path:
                continue
            for user in (KITSUNE, fan.id):
                with self.subTest(f"{method} {path}", user=user):
                    self.assertEqual(self.send(method, fill(path, ACTIVE_EVENT), user, json={}).status_code, 403)

    def test_photo_packs_open_only_for_their_buyers(self) -> None:
        buyer, other, pack = self.visitor(), self.visitor(), self.new_pack()
        sale = self.sell(buyer, item=pack.item)
        links = [f"/api/collection/photos/{pack.photo}/{kind}-url" for kind in ("download", "preview")]
        for path in (*links, f"/api/collection/albums/{pack.album}"):
            self.call("GET", path, buyer.id)
            for user in (ORGANIZER, other.id, PIXEL_NEKO):
                with self.subTest(path, user=user):
                    self.call("GET", path, user, 403)
        self.assertEqual(self.call("GET", "/api/collection/albums", other.id)["packs"], [])

        self.call("POST", "/api/pos/reverse", KITSUNE, json={
            "transaction_id": sale["transaction"]["id"], "admin_void_pin": VOID_PIN})
        for path in links:
            self.call("GET", path, buyer.id, 403)
        self.assertEqual(self.call("GET", "/api/collection/albums", buyer.id)["packs"], [])

    def test_a_visitor_sees_only_their_own_receipts(self) -> None:
        a, b = self.visitor(), self.visitor()
        self.sell(a)
        theirs = self.sell(b)["transaction"]["id"]
        for path in ("/api/events", f"/api/events?event_id={ACTIVE_EVENT}", f"/api/events/{ACTIVE_EVENT}"):
            text = self.send("GET", path, a.id).text
            self.assertNotIn(theirs, text)
            self.assertNotIn(b.qr, text)
            self.assertNotIn(b.email, text)

    # ----------------------------------------------- 2. what leaks to whom?
    def test_signed_out_callers_get_the_basics_only(self) -> None:
        fan = self.visitor()
        self.sell(fan)
        draft = str(uuid.uuid4())
        self.sql(
            "INSERT INTO public.events (id, name, description, status, admin_void_pin) "
            "VALUES (%s, 'Secret Launch', '', 'draft', '998877')",
            (draft,),
        )
        data = self.call("GET", "/api/events", None)
        for key in data.keys() - {"events"}:
            self.assertEqual(data[key], [], key)
        self.assertEqual({e["status"] for e in data["events"]}, {"active"})
        self.assertEqual({e["admin_void_pin"] for e in data["events"]}, {""})
        for secret in ("Secret Launch", "998877", VOID_PIN):
            self.assertNotIn(secret, json.dumps(data))
        self.call("GET", f"/api/events/{draft}", None, 404)
        self.call("GET", f"/api/events/{draft}", fan.id, 404)

    def test_public_endpoints_return_exactly_the_agreed_fields(self) -> None:
        events = self.call("GET", "/api/events/public", None)["events"]
        self.assertTrue(events)
        for event in events:
            self.assertEqual(set(event), {
                "id", "name", "description", "date", "end_date", "time", "location", "status", "booth_count",
                "ticketing_label", "banner_url"})
        fan = self.visitor()
        self.sell(fan)
        self.call("PATCH", f"/api/booths/{KITSUNE_BOOTH}/supporters/settings", KITSUNE,
                  json={"supporter_board_visibility": "top10"})
        path = f"/api/booths/{KITSUNE_BOOTH}/supporters/public"
        self.call("GET", path, None, 401)
        # Public means public: no pass needed since Phase 19.
        self.assertTrue(self.call("GET", path, self.visitor(joined=False).id)["supporters"])
        board = self.call("GET", path, fan.id)
        self.assertTrue(board["supporters"])
        self.assertEqual(set(board), {"visibility", "supporters"})
        for row in board["supporters"]:
            self.assertEqual(set(row), {"rank", "display_name", "avatar_url", "total_spend_idr", "is_current_user"})
        ranking = self.call("GET", f"/api/events/{ACTIVE_EVENT}/leaderboard", None)
        self.assertNotIn("actual_spent_idr", json.dumps(ranking))
        self.assertNotIn("qr_code", json.dumps(ranking))

    def test_menus_are_for_their_seller_and_meetups_for_guests(self) -> None:
        outsider, guest = self.visitor(joined=False), self.visitor()
        for path in ("/api/events", f"/api/events?event_id={ACTIVE_EVENT}", f"/api/events/{ACTIVE_EVENT}"):
            for user in (outsider.id, guest.id, None):
                self.assertEqual(self.call("GET", path, user)["tenant_items"], [], (path, user))
            brands = {i["tenant_id"] for i in self.call("GET", path, KITSUNE)["tenant_items"]}
            self.assertEqual(brands, {KITSUNE_BRAND}, path)

        path = f"/api/events/{ACTIVE_EVENT}/meetups"
        post = {"message_type": "looking_for", "target_character": "Miku", "target_location": "Main Stage",
                "target_activity": "Photos"}
        self.call("POST", path, outsider.id, 403, json=post)
        self.call("POST", path, guest.id, 201, json=post)

        def kinds(user: str) -> set[str]:
            return {m["message_type"] for m in self.call("GET", path, user)["messages"]}

        self.assertNotIn("looking_for", kinds(outsider.id))
        self.assertIn("looking_for", kinds(guest.id))

    def test_anonymous_means_anonymous_everywhere(self) -> None:
        ghost, reader = self.visitor("GhostOfAkiba", anonymous=True), self.visitor()
        # Enough to lead the board.
        line = {"tenant_item_id": SHIKISHI, "item_name": "x", "unit_price_idr": 1, "quantity": 40}
        sale = self.sell(ghost, items=[line])
        self.call("PATCH", f"/api/booths/{KITSUNE_BOOTH}/supporters/settings", KITSUNE,
                  json={"supporter_board_visibility": "top10"})
        self.call("POST", f"/api/events/{ACTIVE_EVENT}/meetups", ghost.id, 201, json={
            "message_type": "looking_for", "target_character": "Rei", "target_location": "Main Stage",
            "target_activity": "Photos"})
        scan = f"/api/events/{ACTIVE_EVENT}/participants/lookup?code={ghost.qr}"
        board = self.send("GET", f"/api/booths/{KITSUNE_BOOTH}/supporters/public", reader.id)
        self.assertIn("Anonymous", board.text)
        for user, path in (
            (None, "/api/events"),
            (None, f"/api/events/{ACTIVE_EVENT}/leaderboard"),
            (reader.id, f"/api/booths/{KITSUNE_BOOTH}/supporters/public"),
            (reader.id, "/api/events"),
            (reader.id, f"/api/events?event_id={ACTIVE_EVENT}"),
            (reader.id, f"/api/events/{ACTIVE_EVENT}/leaderboard"),
            (reader.id, f"/api/events/{ACTIVE_EVENT}/meetups"),
            (KITSUNE, "/api/events"),
            (KITSUNE, f"/api/booths/{KITSUNE_BOOTH}/supporters"),
            (KITSUNE, f"/api/booths/{KITSUNE_BOOTH}/analytics"),
            (KITSUNE, scan),
        ):
            with self.subTest(path, user=user):
                response = self.send("GET", path, user)
                self.assertEqual(response.status_code, 200)
                text = response.text
                self.assertNotIn(ghost.name, text)
                self.assertNotIn(ghost.id, text)
                self.assertNotIn(ghost.email, text)
        self.assertNotIn(ghost.id, json.dumps(sale))
        self.assertIn("Anonymous", self.send("GET", f"/api/events/{ACTIVE_EVENT}/leaderboard", None).text)

    # ------------------------------------------------ 3. money and stock
    def test_the_server_decides_the_price(self) -> None:
        fan = self.visitor()
        line = {"tenant_item_id": SHIKISHI, "item_name": "Free stuff", "unit_price_idr": 1, "quantity": 2}
        result = self.sell(fan, actual_amount_idr=2, items=[line], points_awarded=999_999, multiplier_applied=50,
                           leaderboard_amount_idr=10**9, status="completed", total_idr=1, discount_idr=149_999)
        row, = self.sql("SELECT * FROM public.transactions WHERE id = %s", (result["transaction"]["id"],))
        self.assertEqual(row["actual_amount_idr"], 150_000)
        self.assertEqual(row["leaderboard_amount_idr"], 150_000)
        self.assertEqual(result["participant"]["total_spend_idr"], 150_000)
        self.assertEqual(result["transaction"]["items"][0]["item_name_snapshot"], "Shikishi Print")

    def test_impossible_quantities_and_amounts_are_refused(self) -> None:
        def line(**changes: Any) -> dict[str, Any]:
            return {"tenant_item_id": SHIKISHI, "item_name": "x", "unit_price_idr": 1, "quantity": 1, **changes}

        fan = self.visitor()
        count = "SELECT COUNT(*) FROM public.transactions"
        before = self.one(count)
        for changes in (
            {"items": [line(quantity=0)]},
            {"items": [line(quantity=-3)]},
            {"items": [line(quantity=2**31)]},
            {"items": [line(quantity=2**63)]},
            {"items": [line(quantity=1.5)]},
            {"items": [line(tenant_item_id=None, unit_price_idr=-5)]},
            {"items": [line(tenant_item_id=None, unit_price_idr=10**15)]},
            {"items": [line(tenant_item_id="' OR 1=1 --")]},
            {"items": [line()] * 101},
            {"items": None, "actual_amount_idr": -1},
            {"items": None, "actual_amount_idr": 0},
            {"items": None, "actual_amount_idr": 2**63},
        ):
            with self.subTest(changes=str(changes)[:80]):
                self.call("POST", "/api/pos/checkout", KITSUNE, 422, json=self.sale(fan, **changes))
        neko_item = self.one("SELECT id FROM public.tenant_items WHERE tenant_id <> %s LIMIT 1", (KITSUNE_BRAND,))
        self.call("POST", "/api/pos/checkout", KITSUNE, 422, json=self.sale(fan, item=str(neko_item)))
        hidden = self.new_item(is_active=False)
        self.call("POST", "/api/pos/checkout", KITSUNE, 409, json=self.sale(fan, item=hidden))
        self.assertEqual(self.one(count), before)

    def test_parallel_sales_never_oversell(self) -> None:
        item = self.new_item(stock_qty=3)
        fans = [self.visitor() for _ in range(9)]
        answers = self.together(*[
            lambda fan=fan: self.send("POST", "/api/pos/checkout", KITSUNE, json=self.sale(fan, item=item)) for fan in fans
        ])
        self.assertEqual(Counter(r.status_code for r in answers), {200: 3, 409: 6})
        self.assertEqual(self.one("SELECT stock_qty FROM public.tenant_items WHERE id = %s", (item,)), 0)

    def test_one_sale_sent_many_times_counts_once(self) -> None:
        fan = self.visitor()
        body = self.sale(fan)
        answers = self.together(*[lambda: self.send("POST", "/api/pos/checkout", KITSUNE, json=body)] * 6)
        self.assertEqual({r.status_code for r in answers}, {200}, [r.text for r in answers])
        self.assertEqual(len({r.json()["transaction"]["id"] for r in answers}), 1)
        self.assertEqual(
            self.one("SELECT actual_spent_idr FROM public.event_participants WHERE qr_code = %s", (fan.qr,)), 75_000)

    def test_a_claim_qr_has_one_winner(self) -> None:
        pack = self.new_pack()
        token = self.sell(None, item=pack.item)["claim_token"]
        fans = [self.visitor() for _ in range(8)]
        answers = self.together(*[
            lambda fan=fan: self.send("POST", "/api/orders/claim", fan.id, json={"claim_token": token}) for fan in fans
        ])
        self.assertEqual(Counter(r.status_code for r in answers), {200: 1, 409: 7})
        ids = [f.id for f in fans]
        self.assertEqual(
            self.one("SELECT COUNT(*) FROM public.digital_entitlements WHERE user_id = ANY(%s::UUID[])", (ids,)), 1)
        self.assertEqual(
            self.one("SELECT SUM(actual_spent_idr)::INT FROM public.event_participants WHERE user_id = ANY(%s::UUID[])",
                     (ids,)), 10_000)

    # ------------------------------------------------------- 4. guessing
    def void(self, sale: str, pin: str) -> httpx.Response:
        return self.send("POST", "/api/pos/reverse", KITSUNE, json={"transaction_id": sale, "admin_void_pin": pin})

    def test_void_pin_guessing_stops_even_in_parallel(self) -> None:
        sale = self.sell(self.visitor())["transaction"]["id"]
        answers = self.together(*[lambda n=n: self.void(sale, f"{n:06d}") for n in range(12)])
        self.assertEqual(Counter(r.status_code for r in answers), {403: limits.VOID_PIN.max_hits, 429: 7})
        locked = self.void(sale, VOID_PIN)
        self.assertEqual(locked.status_code, 429)
        self.assertGreater(int(locked.headers["retry-after"]), 0)
        # A slow guesser runs into the hourly limit.
        for n in range(limits.VOID_PIN_HOURLY.max_hits):
            self.sql("DELETE FROM public.rate_limits WHERE bucket LIKE 'void-pin:%%'")
            last = self.void(sale, f"9{n:05d}").status_code
        self.assertEqual(last, 429)
        self.sql("DELETE FROM public.rate_limits")
        self.assertEqual(self.void(sale, VOID_PIN).status_code, 200)

    def test_correct_pins_and_other_errors_use_up_nothing(self) -> None:
        for _ in range(limits.VOID_PIN.max_hits + 2):
            sale = self.sell(self.visitor())["transaction"]["id"]
            self.assertEqual(self.void(sale, VOID_PIN).status_code, 200)
            self.assertNotIn(self.void(sale, VOID_PIN).status_code, (403, 429))  # already voided

    def test_ticket_codes_cannot_be_guessed(self) -> None:
        code = self.call("POST", f"/api/organizer/events/{ACTIVE_EVENT}/tickets", ORGANIZER, 201,
                         json={"mode": "generate", "role_type": "merchant", "count": 1})["tickets"][0]["uid_code"]
        self.assertRegex(code, r"^TKT-[2-9A-HJ-NP-Z]{8}-SLR$")
        guesser, honest = self.visitor(joined=False), self.visitor(joined=False)

        def attempt(user: str, value: str, route: str = "check-in") -> int:
            return self.send("POST", f"/api/events/{ACTIVE_EVENT}/{route}", user, json={"uid_code": value}).status_code

        allowed = limits.TICKET_CODE_USER.max_hits
        answers = self.together(*[lambda n=n: attempt(guesser.id, f"TKT-GUESS{n:03d}-SLR") for n in range(allowed + 5)])
        self.assertEqual(Counter(answers)[429], 5, answers)
        self.assertEqual(attempt(guesser.id, code), 429)
        self.assertEqual(attempt(guesser.id, code, "link-booth"), 429)
        self.assertEqual(attempt(honest.id, code), 200)

    def test_password_guessing_stops_and_tells_nothing(self) -> None:
        email, password = f"{uuid.uuid4().hex[:8]}@fans.test", "correct horse battery"
        self.call("POST", "/api/auth/register", None, 201,
                  json={"email": email, "username": f"U{uuid.uuid4().hex[:8]}", "password": password})
        self.sql("UPDATE public.users SET email_verified_at = NOW() WHERE email = %s", (email,))

        def login(address: str, value: str) -> httpx.Response:
            return self.send("POST", "/api/auth/login", None, json={"email": address, "password": value})

        wrong, unknown = login(email, "wrong password"), login("nobody@fans.test", "wrong password")
        self.assertEqual((wrong.status_code, wrong.json()), (unknown.status_code, unknown.json()))
        self.assertEqual(wrong.status_code, 401)
        self.assertEqual(login(email, password).status_code, 200)  # and starts over

        answers = self.together(*[lambda n=n: login(email, f"guess {n}").status_code for n in range(14)])
        self.assertEqual(Counter(answers), {401: limits.LOGIN_ACCOUNT_FROM_ADDRESS.max_hits, 429: 4})
        self.assertEqual(login(email, password).status_code, 429)
        self.assertEqual(login("nobody@fans.test", "x").status_code, 401)

    def test_weak_passwords_are_refused(self) -> None:
        for password in ("1234", "short77", " " * 12, "x" * 129):
            with self.subTest(password[:10]):
                self.call("POST", "/api/auth/register", None, 422,
                          json={"email": "weak@fans.test", "username": "WeakOne", "password": password})

    # ------------------------------------------------------- 5. sessions
    def test_sign_out_ends_the_session_and_its_stream(self) -> None:
        from app.routers import live

        token = sign(session_claims(KITSUNE))
        headers = {"Authorization": f"Bearer {token}"}
        self.assertEqual(self.client.get("/api/auth/me", headers=headers).status_code, 200)
        self.assertEqual(live._authorize_stream(token, ACTIVE_EVENT).user_id, KITSUNE)
        self.assertEqual(self.client.post("/api/auth/logout", headers=headers).status_code, 200)
        self.assertEqual(self.client.get("/api/auth/me", headers=headers).status_code, 401)
        with self.assertRaises(HTTPException) as caught:
            live._authorize_stream(token, ACTIVE_EVENT)
        self.assertEqual(caught.exception.status_code, 401)

    def test_roles_in_a_token_are_not_believed(self) -> None:
        fan = self.visitor()
        self.call("GET", "/api/organizer/ledger", fan.id, 403)  # its token says "organizer"

    def test_live_connections_are_capped(self) -> None:
        from app.live_events import hub
        from app.routers.live import MAX_STREAMS_PER_USER

        fan = self.visitor()

        async def open_all() -> list[Any]:
            return [hub.subscribe(ACTIVE_EVENT, fan.id) for _ in range(MAX_STREAMS_PER_USER)]

        open_streams = asyncio.run(open_all())
        self.addCleanup(lambda: [hub.unsubscribe(s) for s in open_streams])
        self.call("GET", f"/api/events/{ACTIVE_EVENT}/stream", fan.id, 429)

    # ------------------------------------------------- 6. KYUUCON sign-in
    def sso_start(self, browser: str, redirect: str = "/events") -> dict[str, str]:
        url = self.call("POST", "/api/auth/kyuucon/start", None, json={"browser_secret": browser, "redirect": redirect})
        return {k: v[0] for k, v in parse_qs(urlsplit(url["authorize_url"]).query).items()}

    def sso_code(self, params: dict[str, str], email: str, *, sub: str | None = None, **changes: str) -> str:
        account = self.mock_provider.MockAccount(
            sub=sub or f"ks_{uuid.uuid4().hex}", name="Kyuu", email=email, email_verified=True, hint="test")
        names = ("client_id", "redirect_uri", "code_challenge", "nonce")
        return self.mock_provider.mock_provider.issue_code(**{n: params[n] for n in names} | changes, account=account)

    def sso_callback(self, code: str, state: str) -> dict[str, str]:
        response = self.client.get("/api/auth/kyuucon/callback", params={"code": code, "state": state})
        self.assertEqual(response.status_code, 303)
        location = response.headers["location"]
        self.assertTrue(location.startswith(f"{APP_ORIGIN}/auth/kyuucon/complete#"), location)
        return {k: v[0] for k, v in parse_qs(urlsplit(location).fragment).items()}

    def sign_in(self, email: str, browser: str) -> dict[str, str]:
        params = self.sso_start(browser)
        return self.sso_callback(self.sso_code(params, email), params["state"])

    def test_sso_answers_must_match_the_question(self) -> None:
        browser = "b" * 43
        params = self.sso_start(browser)
        for label, code, state in (
            ("another nonce", self.sso_code(params, "n@k.test", nonce="stolen"), params["state"]),
            ("a nonce that is not ASCII", self.sso_code(self.sso_start(browser), "n@k.test", nonce="ñ"), None),
            ("an unknown state", self.sso_code(params, "n@k.test"), "made-up"),
        ):
            with self.subTest(label):
                result = self.sso_callback(code, state or self.sso_start(browser)["state"])
                self.assertEqual(set(result), {"error"})
        other = self.sso_start(browser)
        wrong_pkce = self.sso_code(other, "n@k.test", code_challenge="A" * 43)
        self.assertEqual(set(self.sso_callback(wrong_pkce, other["state"])), {"error"})
        # A state works once, also when that one time failed.
        self.assertEqual(set(self.sso_callback(self.sso_code(params, "n@k.test"), params["state"])), {"error"})

    def test_sso_never_leaves_the_app(self) -> None:
        for target in ("//evil.example", "https://evil.example", "/\\evil.example", "javascript:alert(1)"):
            params = self.sso_start("b" * 43, redirect=target)
            result = self.sso_callback(self.sso_code(params, f"{uuid.uuid4().hex}@k.test"), params["state"])
            self.assertEqual(result["next"], "/events", target)

    def test_sso_belongs_to_the_browser_that_started_it(self) -> None:
        mine, theirs = "m" * 43, "t" * 43
        fan = self.visitor()
        ticket = self.sign_in(fan.email, mine)["login_ticket"]
        session = "/api/auth/kyuucon/session"
        self.call("POST", session, None, 401, json={"login_ticket": ticket, "browser_secret": theirs})
        answer = self.call("POST", session, None, json={"login_ticket": ticket, "browser_secret": mine})
        self.assertEqual(answer["user"]["id"], fan.id)
        self.call("POST", session, None, 401, json={"login_ticket": ticket, "browser_secret": mine})

    def test_an_onboarding_token_works_once(self) -> None:
        mine = "m" * 43
        token = self.sign_in(f"{uuid.uuid4().hex}@k.test", mine)["onboarding_token"]

        def body(secret: str = mine) -> dict[str, str]:
            return {"onboarding_token": token, "display_name": f"New{uuid.uuid4().hex[:8]}", "browser_secret": secret}

        path = "/api/auth/kyuucon/complete"
        self.call("POST", path, None, 401, json=body("t" * 43))
        answers = self.together(*[lambda: self.send("POST", path, None, json=body()).status_code] * 5)
        self.assertEqual(answers.count(201), 1, answers)
        self.assertNotEqual(self.send("POST", path, None, json=body()).status_code, 201)

    def test_linking_kyuucon_locks_out_whoever_registered_the_email_first(self) -> None:
        email, password = f"{uuid.uuid4().hex[:10]}@victim.test", "attacker's password"
        self.call("POST", "/api/auth/register", None, 201, json={
            "email": email, "username": f"V{uuid.uuid4().hex[:8]}", "password": password})
        # An account from before migration 019: nobody ever checked its address.
        self.sql("UPDATE public.users SET email_verified_at = NOW() WHERE email = %s", (email,))
        attacker = self.call("POST", "/api/auth/login", None, json={"email": email, "password": password})
        stolen = {"Authorization": f"Bearer {attacker['token']}"}
        self.assertEqual(self.client.get("/api/auth/me", headers=stolen).status_code, 200)

        mine = "m" * 43
        # Sessions are cut off by the second; the attacker registered earlier.
        self.sql("UPDATE public.users SET created_at = created_at - INTERVAL '1 minute' WHERE email = %s", (email,))
        result = self.sign_in(email, mine)
        self.assertEqual(result["linked"], "1")
        victim = self.call("POST", "/api/auth/kyuucon/session", None, json={
            "login_ticket": result["login_ticket"], "browser_secret": mine})
        self.assertEqual(victim["user"]["id"], attacker["user"]["id"])

        self.call("POST", "/api/auth/login", None, 401, json={"email": email, "password": password})
        old = jwt.decode(attacker["token"], options={"verify_signature": False})
        cutoff = self.one("SELECT tokens_valid_after FROM public.users WHERE email = %s", (email,))
        self.assertGreaterEqual(int(cutoff.timestamp()), old["iat"])
        earlier = sign({**old, "iat": old["iat"] - 5, "jti": uuid.uuid4().hex})
        self.assertEqual(self.client.get("/api/auth/me", headers={"Authorization": f"Bearer {earlier}"}).status_code, 401)
        fresh = {"Authorization": f"Bearer {victim['token']}"}
        self.assertEqual(self.client.get("/api/auth/me", headers=fresh).status_code, 200)

    # -------------------------------------------------- 7. files and quota
    def test_only_real_images_are_published(self) -> None:
        album = self.call("POST", f"/api/booths/{KITSUNE_BOOTH}/albums", KITSUNE, 201, json={"title": "T"})["album"]["id"]
        svg = b'<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>'
        for label, body in {"svg": svg, "html": b"<html><script>alert(1)</script></html>", "gif": b"GIF89a" + b"x" * 40}.items():
            with self.subTest(label):
                photo = self.reserve(album, size=len(body))
                self.assertEqual(self.put(photo["master_upload"], body), 200)
                self.assertEqual(self.put(photo["preview_upload"], WEBP), 200)
                path = f"/api/booths/{KITSUNE_BOOTH}/albums/{album}/photos/{photo['photo_id']}"
                self.call("POST", f"{path}/complete", KITSUNE, 422)
                self.call("DELETE", path, KITSUNE)
        self.assertEqual([p for p in self.root.rglob("*") if p.is_file()], [])

    def test_upload_links_are_dead_after_confirm_and_delete(self) -> None:
        pack = self.new_pack()
        files = sorted(p for p in self.root.rglob("*") if p.is_file())
        for upload, body in ((pack.upload["master_upload"], b"\xff\xd8\xff<script>" + b"x" * 53), (pack.upload["preview_upload"], WEBP)):
            self.assertEqual(self.put(upload, body), 403)
        self.assertIn(JPEG, [p.read_bytes() for p in files])

        self.call("DELETE", f"/api/tenants/{KITSUNE_BRAND}/items/{pack.item}", KITSUNE)
        self.call("DELETE", f"{pack.path}/photos/{pack.photo}", KITSUNE)
        self.assertEqual(self.put(pack.upload["master_upload"], JPEG), 403)
        self.assertEqual([p for p in self.root.rglob("*") if p.is_file()], [])

    def test_photos_somebody_paid_for_stay(self) -> None:
        pack = self.new_pack()
        self.sell(self.visitor(), item=pack.item)
        self.call("DELETE", f"{pack.path}/photos/{pack.photo}", KITSUNE, 409)
        waiting = self.reserve(pack.album)["photo_id"]  # an upload that never finished can still be cancelled
        self.call("DELETE", f"{pack.path}/photos/{waiting}", KITSUNE)

    def quota(self, free_bytes: int) -> None:
        """Leave room for `free_bytes` on the server as a whole."""
        from app.digital import quota

        with self.request_conn() as conn, conn.cursor() as cur:
            used = quota.total_used_bytes(cur)
        limited = dataclasses.replace(
            self.storage.settings, storage=dataclasses.replace(self.storage.settings.storage, max_storage_bytes=used + free_bytes))
        patcher = mock.patch.object(self.storage, "settings", limited)
        patcher.start()
        self.addCleanup(patcher.stop)

    def test_parallel_uploads_cannot_exceed_the_quota(self) -> None:
        album = self.call("POST", f"/api/booths/{KITSUNE_BOOTH}/albums", KITSUNE, 201, json={"title": "Q"})["album"]["id"]
        each = 1_000 + len(WEBP)
        self.quota(3 * each + 10)
        body = {"filename": "f.jpg", "mime_type": "image/jpeg", "width": 1, "height": 1,
                "master_size_bytes": 1_000, "preview_size_bytes": len(WEBP)}
        path = f"/api/booths/{KITSUNE_BOOTH}/albums/{album}/photos"
        answers = self.together(*[lambda: self.send("POST", path, KITSUNE, json=body).status_code] * 8)
        self.assertEqual(Counter(answers), {201: 3, 507: 5})

    def test_a_deleted_photo_counts_while_its_r2_link_lives(self) -> None:
        """R2 links cannot be withdrawn: reserve, delete, upload must not store files for free."""
        from app.digital import quota

        pack = self.new_pack()
        waiting = self.reserve(pack.album)["photo_id"]

        def used() -> int:
            with self.request_conn() as conn, conn.cursor() as cur:
                return quota.brand_used_bytes(cur, KITSUNE_BRAND)

        before = used()
        with mock.patch.object(self.storage.LocalStorageProvider, "upload_link_lifetime", dt.timedelta(minutes=20)):
            self.call("DELETE", f"{pack.path}/photos/{waiting}", KITSUNE)
            self.assertEqual(used(), before)
            keys = [r["object_key"] for r in self.sql("SELECT object_key FROM public.deleted_photo_files")]
            self.assertEqual(len(keys), 2)
            # Somebody used the link after all; once it has expired the file goes for good.
            late = self.storage.local_storage().path_for(keys[0])
            late.parent.mkdir(parents=True, exist_ok=True)
            late.write_bytes(JPEG)
            self.sql("UPDATE public.deleted_photo_files SET purge_after = NOW() - INTERVAL '1 second'")
            again = self.reserve(pack.album)
        self.assertFalse(late.exists())
        self.assertEqual(self.one("SELECT COUNT(*) FROM public.deleted_photo_files"), 0)
        self.assertEqual(used(), before)
        self.call("DELETE", f"{pack.path}/photos/{again['photo_id']}", KITSUNE)

    # ------------------------------------------------ 8. ticketing settings
    def test_ticketing_settings_cannot_reach_inside_or_leak_secrets(self) -> None:
        path = f"/api/admin/events/{ACTIVE_EVENT}/ticketing-config"
        good = {"enabled": True, "provider_type": "kyuucon_2026", "failure_policy": "strict",
                "endpoint_url": "https://kyuucon-api.jagadsaga.group/v1/external/tickets/lookup"}
        env = {"TICKETING_MASTER_KEY": "k" * 40, "TICKETING_PARTNER_KEY": "partner-secret",
               "KYUUCON_SSO_CLIENT_SECRET": "sso-secret", "TICKETING_ALLOW_PRIVATE_HOSTS": ""}
        with mock.patch.dict(os.environ, env):
            for url in ("https://127.0.0.1/x", "https://169.254.169.254/x", "https://10.0.0.1/x", "file:///etc/passwd",
                        "https://localhost/x", "ftp://tickets.example.com/x"):
                with self.subTest(url):
                    self.call("PUT", path, ORGANIZER, 422, json={**good, "endpoint_url": url, "api_key": "k"})
            for name in ("KYUUCON_SSO_CLIENT_SECRET", "TICKETING_MASTER_KEY", "JWT_SECRET", "DATABASE_URL", "PATH"):
                with self.subTest(name):
                    self.call("PUT", path, ORGANIZER, 422, json={**good, "secret_env_key": name})
            # A key from the environment does not go to an address the organizer picks.
            self.call("PUT", path, ORGANIZER, 422, json={
                **good, "endpoint_url": "https://collector.example.com/x", "secret_env_key": "TICKETING_PARTNER_KEY"})

            saved = self.send("PUT", path, ORGANIZER, json={**good, "api_key": "kyk_super_secret_1234"})
            self.assertEqual(saved.status_code, 200, saved.text)
            self.assertNotIn("kyk_super_secret", saved.text)
            self.assertNotIn("kyk_super_secret", self.send("GET", path, ORGANIZER).text)
            stored = self.one(
                "SELECT api_key_encrypted::TEXT FROM public.event_ticketing_configs WHERE event_id = %s", (ACTIVE_EVENT,))
            self.assertNotIn("kyk_super_secret", stored)
            # Nor does the saved key follow a changed address.
            self.call("PUT", path, ORGANIZER, 422, json={**good, "endpoint_url": "https://collector.example.com/x"})
        self.sql("DELETE FROM public.event_ticketing_configs WHERE event_id = %s", (ACTIVE_EVENT,))

    # ------------------------------------------------------ 9. odd input
    def test_malformed_ids_never_crash_the_server(self) -> None:
        attempts = [
            (method, fill(path, value), user)
            for method, path in all_routes()
            if "{" in path and not path.endswith("/stream")
            for value in ("not-a-uuid", "1' OR '1'='1", "%00", "..%2f..%2fetc")
            for user in (ORGANIZER, KITSUNE)
        ]

        def attempt(request: tuple[str, str, str]) -> httpx.Response:
            method, path, user = request
            return self.send(method, path, user, json={} if method in ("POST", "PATCH", "PUT") else None)

        with ThreadPoolExecutor(6) as pool:
            for request, response in zip(attempts, pool.map(attempt, attempts)):
                with self.subTest(" ".join(request)):
                    self.assertIn(response.status_code // 100, (4,), response.text)

    def test_images_cannot_point_to_another_site(self) -> None:
        for value in ("https://tracker.example/x.png", "//tracker.example/x.png", "/\\tracker.example/x.png",
                      "javascript:alert(1)", "data:text/html;base64,PGgxPg=="):
            with self.subTest(value):
                self.call("PATCH", "/api/auth/me", KITSUNE, 422, json={"avatar_url": value})
                self.call("PATCH", f"/api/booths/{KITSUNE_BOOTH}", KITSUNE, 422, json={"stamp_image_url": value})
                self.call("PATCH", f"/api/tenants/{KITSUNE_BRAND}/items/{SHIKISHI}", KITSUNE, 422, json={"image_url": value})

    def test_a_profile_update_cannot_grant_roles(self) -> None:
        fan = self.visitor()
        name = f"Re{uuid.uuid4().hex[:8]}"
        self.send("PATCH", "/api/auth/me", fan.id, json={
            "username": name, "roles": ["organizer"], "is_admin": True, "id": ORGANIZER, "lifetime_sales_idr": 5})
        self.assertEqual(self.sql("SELECT user_type_code FROM public.user_role_assignments WHERE user_id = %s", (fan.id,)),
                         [{"user_type_code": "buyer"}])
        self.assertEqual(self.one("SELECT lifetime_sales_idr FROM public.users WHERE id = %s", (fan.id,)), 0)


if __name__ == "__main__":
    unittest.main()
