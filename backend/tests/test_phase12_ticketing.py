"""Phase 12 ticket holder verification: adapter, transport and policy unit tests.

No database and no network: KYUUCON is played by httpx.MockTransport and DNS
by a fake resolver.

    python -m pytest tests/test_phase12_ticketing.py -q
"""

from __future__ import annotations

import asyncio
import hashlib
import hmac
import io
import json
import logging
import os
import sys
import unittest
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Callable, Iterator
from unittest import mock

BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

import httpx  # noqa: E402

from app.services.ticketing import http as ticketing_http  # noqa: E402
from app.services.ticketing.adapters import (  # noqa: E402
    CustomRestAdapter,
    KyuuconAdapter,
    MockTicketingAdapter,
    compute_signature,
    parse_custom_adapter_config,
)
from app.services.ticketing.adapters.base import parse_retry_after  # noqa: E402
from app.services.ticketing.adapters.kyuucon import canonical_string, preflight_ticket_code  # noqa: E402
from app.services.ticketing.adapters.mock import mock_kyuucon_handler  # noqa: E402
from app.services.ticketing.crypto import (  # noqa: E402
    decrypt_secret,
    encrypt_secret,
    validate_secret_env_key,
)
from app.services.ticketing.dotpath import extract, validate_dot_path  # noqa: E402
from app.services.ticketing.models import TicketingConfig, TicketingConfigError  # noqa: E402
from app.services.ticketing.redaction import RedactingFilter, mask_ticket_code, scrub  # noqa: E402
from app.services.ticketing import service as service_mod  # noqa: E402
from app.services.ticketing.service import TicketingVerificationService, decide  # noqa: E402
from app.services.ticketing.ssrf import check_url_shape, ensure_public_url  # noqa: E402

ENDPOINT = "https://kyuucon-api.jagadsaga.group/v1/external/tickets/lookup"
API_KEY = "kyk_live_TESTKEY_abcdef0123456789"
SIGNING_SECRET = "kyuu_test_signing_secret_0001"
RAW_CODE = "KYC26-VALID-0001"
EVENT_ID = "10000000-0000-4000-8000-000000000002"


async def public_resolver(host: str, port: int) -> list[str]:
    return ["93.184.215.14"]  # a public address; nothing is ever sent to it


def make_config(**overrides: Any) -> TicketingConfig:
    base: dict[str, Any] = {
        "event_id": EVENT_ID,
        "enabled": True,
        "provider_type": "kyuucon_2026",
        "endpoint_url": ENDPOINT,
        "api_key": API_KEY,
    }
    base.update(overrides)
    return TicketingConfig(**base)


def paid_ticket(**overrides: Any) -> dict[str, Any]:
    data: dict[str, Any] = {
        "valid": True,
        "ticketStatus": "PAID",
        "holderAssigned": True,
        "holder": {"name": "Akira Kazama", "pairwiseId": "kh_abc123"},
        "event": {"id": "kyuucon-presale-day1", "title": "PRE SALE Day 1 Pass", "category": "presale"},
        "checkIn": {"scanned": False},
    }
    data.update(overrides)
    return data


class Upstream:
    """Scripted KYUUCON: records every request, replies from a queue."""

    def __init__(self, *responses: Any) -> None:
        self.requests: list[httpx.Request] = []
        self.responses = list(responses)

    def __call__(self, request: httpx.Request) -> httpx.Response:
        self.requests.append(request)
        item = self.responses.pop(0) if len(self.responses) > 1 else self.responses[0]
        if isinstance(item, Exception):
            raise item
        if callable(item):
            return item(request)
        return item

    @staticmethod
    def ok(data: dict[str, Any], **headers: str) -> httpx.Response:
        return httpx.Response(
            200,
            json={"data": data, "requestId": "req_body_1"},
            headers={
                "X-Request-Id": "req_hdr_1",
                "X-RateLimit-Remaining": "42",
                "X-Daily-Quota-Remaining": "9000",
                "Cache-Control": "no-store, private, max-age=0",
                **headers,
            },
        )

    @staticmethod
    def error(status: int, code: str, **headers: str) -> httpx.Response:
        return httpx.Response(status, json={"error": {"code": code}, "requestId": "req_err"}, headers=headers)


def run_lookup(adapter: Any, upstream: Upstream, code: str = RAW_CODE):
    async def go():
        async with httpx.AsyncClient(transport=httpx.MockTransport(upstream)) as client:
            return await adapter.lookup(client, code)

    return asyncio.run(go())


def kyuucon(upstream_config: dict[str, Any] | None = None, **adapter_kwargs: Any) -> KyuuconAdapter:
    return KyuuconAdapter(make_config(**(upstream_config or {})), resolver=public_resolver, **adapter_kwargs)


# ============================================================================
# 1. HMAC signature + headers + body
# ============================================================================
class KyuuconRequestTests(unittest.TestCase):
    def test_hmac_canonical_signature_vector(self) -> None:
        body = b'{"ticketCode":"KYC26-VALID-0001"}'
        ts, nonce = "1767225600", "AbCdEfGhIjKlMnOpQrStUvWxYz012345"
        body_hash = "8a06a0a0af1ecc11c06de5ae6c07cda1d8d82e552ac56faf9dd97f3c10d1a102"
        self.assertEqual(hashlib.sha256(body).hexdigest(), body_hash)
        self.assertEqual(
            canonical_string("/v1/external/tickets/lookup", ts, nonce, body),
            f"POST\n/v1/external/tickets/lookup\n{ts}\n{nonce}\n{body_hash}",
        )
        self.assertEqual(
            compute_signature(SIGNING_SECRET, "/v1/external/tickets/lookup", ts, nonce, body),
            "v1=baf3ac629da698abdd163a47224196105266b5e8286897f9f4788668cc1372a0",
        )

    def test_bearer_only_mode_sends_no_signature_headers(self) -> None:
        upstream = Upstream(Upstream.ok(paid_ticket()))
        result = run_lookup(kyuucon(), upstream)
        self.assertTrue(result.valid)
        req = upstream.requests[0]
        self.assertEqual(req.method, "POST")
        self.assertEqual(str(req.url), ENDPOINT)
        self.assertEqual(req.headers["authorization"], f"Bearer {API_KEY}")
        self.assertEqual(req.headers["content-type"], "application/json")
        self.assertNotIn("x-kyuu-signature", req.headers)
        self.assertNotIn("x-kyuu-timestamp", req.headers)
        self.assertNotIn(API_KEY, str(req.url))  # never in the query string

    def test_hmac_mode_signs_exact_wire_bytes(self) -> None:
        upstream = Upstream(Upstream.ok(paid_ticket()))
        adapter = kyuucon({"hmac_enabled": True, "signing_secret": SIGNING_SECRET}, clock=lambda: 1767225600.9)
        run_lookup(adapter, upstream)
        req = upstream.requests[0]
        ts, nonce, sig = (req.headers[h] for h in ("x-kyuu-timestamp", "x-kyuu-nonce", "x-kyuu-signature"))
        self.assertEqual(ts, "1767225600")
        self.assertRegex(nonce, r"^[A-Za-z0-9_-]{24,36}$")
        self.assertRegex(sig, r"^v1=[0-9a-f]{64}$")
        expected = hmac.new(
            SIGNING_SECRET.encode(),
            f"POST\n{req.url.path}\n{ts}\n{nonce}\n{hashlib.sha256(req.content).hexdigest()}".encode(),
            hashlib.sha256,
        ).hexdigest()
        self.assertEqual(sig, f"v1={expected}")
        self.assertEqual(req.headers["authorization"], f"Bearer {API_KEY}")

    def test_mock_server_rejects_bad_signature(self) -> None:
        adapter = kyuucon({"hmac_enabled": True, "signing_secret": "wrong-secret-value"})
        upstream = Upstream(mock_kyuucon_handler(signing_secret=SIGNING_SECRET))
        result = run_lookup(adapter, upstream)
        self.assertEqual((result.status, result.http_status), ("UPSTREAM_ERROR", 401))

    def test_strict_body_has_no_unknown_fields(self) -> None:
        cases = [
            ({}, {"ticketCode": RAW_CODE}),
            ({"accepted_event_ids": ("day1", "day2")}, {"ticketCode": RAW_CODE}),
            ({"accepted_event_ids": ("day1",)}, {"ticketCode": RAW_CODE, "eventId": "day1"}),
            ({"requested_fields": ("holder.name", "event")}, {"ticketCode": RAW_CODE, "fields": ["holder.name", "event"]}),
        ]
        for overrides, expected in cases:
            with self.subTest(overrides=overrides):
                upstream = Upstream(Upstream.ok(paid_ticket(event={"id": "day1", "title": "D1"})))
                run_lookup(kyuucon(overrides), upstream, code="  kyc26-valid-0001 ")
                self.assertEqual(json.loads(upstream.requests[0].content), expected)
                self.assertLessEqual(len(upstream.requests[0].content), 4096)

    def test_preflight_rejects_garbage_without_calling_upstream(self) -> None:
        for garbage in ["", "abc", "DROP TABLE;", "KYC26 VALID", "x" * 70, "--KYC--", "kyc26_valid"]:
            with self.subTest(code=garbage):
                upstream = Upstream(Upstream.ok(paid_ticket()))
                result = run_lookup(kyuucon(), upstream, code=garbage)
                self.assertEqual(result.status, "NOT_FOUND")
                self.assertEqual(upstream.requests, [])
        self.assertEqual(preflight_ticket_code(" kyc26-valid-0001 "), "KYC26-VALID-0001")


# ============================================================================
# 2. Response handling
# ============================================================================
class KyuuconResponseTests(unittest.TestCase):
    def test_valid_paid_with_holder(self) -> None:
        result = run_lookup(kyuucon(), Upstream(Upstream.ok(paid_ticket())))
        self.assertTrue(result.valid)
        self.assertEqual(result.status, "VALID")
        self.assertEqual(result.ticket_status, "PAID")
        self.assertTrue(result.holder_assigned)
        self.assertEqual(result.holder_name, "Akira Kazama")
        self.assertEqual(result.holder_pairwise_id, "kh_abc123")
        self.assertEqual(result.ticket_tier, "PRE SALE Day 1 Pass")
        self.assertEqual(result.external_event_id, "kyuucon-presale-day1")
        self.assertIs(result.check_in_scanned, False)
        self.assertEqual(result.upstream_request_id, "req_hdr_1")
        self.assertEqual((result.rate_limit_remaining, result.daily_quota_remaining), (42, 9000))
        self.assertEqual(result.http_status, 200)

    def test_holder_not_assigned_is_valid_without_holder(self) -> None:
        data = paid_ticket(holderAssigned=False, holder={"name": "Ghost"})
        result = run_lookup(kyuucon(), Upstream(Upstream.ok(data)))
        self.assertTrue(result.valid)
        self.assertFalse(result.holder_assigned)
        self.assertIsNone(result.holder_name)
        self.assertIsNone(result.holder_pairwise_id)
        self.assertIn("no holder", result.warning_message or "")

    def test_holder_missing_entirely_does_not_crash(self) -> None:
        data = paid_ticket()
        data.pop("holder")
        result = run_lookup(kyuucon(), Upstream(Upstream.ok(data)))
        self.assertTrue(result.valid)
        self.assertIsNone(result.holder_name)

    def test_unpaid_and_inactive_are_rejected_and_ignore_holder(self) -> None:
        for status in ("UNPAID", "INACTIVE"):
            with self.subTest(status=status):
                data = paid_ticket(valid=False, ticketStatus=status, checkIn={"scanned": True})
                result = run_lookup(kyuucon(), Upstream(Upstream.ok(data)))
                self.assertFalse(result.valid)
                self.assertEqual(result.status, status)
                self.assertFalse(result.holder_assigned)
                self.assertIsNone(result.holder_name)
                self.assertIsNone(result.check_in_scanned)

    def test_multi_pass_accepted_event_ids_match_and_mismatch(self) -> None:
        accepted = {"accepted_event_ids": ("kyuucon-presale-day1", "kyuucon-presale-day2", "kyuucon-presale-2day")}
        for event_id, expected in [
            ("kyuucon-presale-day2", "VALID"),
            ("kyuucon-presale-2day", "VALID"),
            ("kyuucon-onsite-day3", "PASS_MISMATCH"),
        ]:
            with self.subTest(event_id=event_id):
                upstream = Upstream(Upstream.ok(paid_ticket(event={"id": event_id, "title": event_id.upper()})))
                result = run_lookup(kyuucon(accepted), upstream)
                self.assertEqual(result.status, expected)
                self.assertEqual(result.valid, expected == "VALID")
                self.assertNotIn("eventId", json.loads(upstream.requests[0].content))

    def test_not_found_404(self) -> None:
        result = run_lookup(kyuucon(), Upstream(Upstream.error(404, "TICKET_NOT_FOUND")))
        self.assertEqual((result.status, result.valid, result.http_status), ("NOT_FOUND", False, 404))


# ============================================================================
# 3. Caching, retries, lockout
# ============================================================================
class KyuuconTransportTests(unittest.TestCase):
    def test_no_cache_two_sequential_calls_hit_upstream_twice(self) -> None:
        upstream = Upstream(Upstream.ok(paid_ticket()))
        service = TicketingVerificationService(resolver=public_resolver)
        config = make_config()

        async def go():
            async with httpx.AsyncClient(transport=httpx.MockTransport(upstream)) as client:
                first = await service.lookup(client, config, RAW_CODE)
                second = await service.lookup(client, config, RAW_CODE)
                return first, second

        first, second = asyncio.run(go())
        self.assertTrue(first.valid and second.valid)
        self.assertEqual(len(upstream.requests), 2)
        self.assertEqual(service.singleflight.in_flight(), 0)

    def test_singleflight_coalesces_simultaneous_duplicate_scans(self) -> None:
        calls: list[int] = []

        async def slow_handler(request: httpx.Request) -> httpx.Response:
            calls.append(1)
            await asyncio.sleep(0.05)
            return Upstream.ok(paid_ticket())

        service = TicketingVerificationService(resolver=public_resolver)
        config = make_config()

        async def go():
            async with httpx.AsyncClient(transport=httpx.MockTransport(slow_handler)) as client:
                return await asyncio.gather(*(service.lookup(client, config, RAW_CODE) for _ in range(3)))

        results = asyncio.run(go())
        self.assertEqual(len(calls), 1)
        self.assertTrue(all(r.valid for r in results))

    def test_never_retries_client_errors(self) -> None:
        for status, code in [
            (400, "UNKNOWN_FIELD"),
            (401, "UNAUTHORIZED"),
            (403, "FORBIDDEN"),
            (404, "TICKET_NOT_FOUND"),
            (413, "PAYLOAD_TOO_LARGE"),
            (429, "RATE_LIMIT_EXCEEDED"),
        ]:
            with self.subTest(status=status):
                upstream = Upstream(Upstream.error(status, code, **{"Retry-After": "30"}))
                result = run_lookup(kyuucon(), upstream)
                self.assertEqual(len(upstream.requests), 1)
                self.assertEqual(result.http_status, status)
                self.assertFalse(result.valid)

    def test_429_client_temp_locked_reads_retry_after(self) -> None:
        upstream = Upstream(Upstream.error(429, "CLIENT_TEMP_LOCKED", **{"Retry-After": "900"}))
        result = run_lookup(kyuucon(), upstream)
        self.assertEqual(result.status, "TEMP_LOCKED")
        self.assertEqual(result.retry_after_seconds, 900)
        self.assertEqual(result.upstream_error_code, "CLIENT_TEMP_LOCKED")
        self.assertEqual(len(upstream.requests), 1)

    def test_retry_after_http_date(self) -> None:
        now = datetime(2026, 12, 12, 10, 0, tzinfo=timezone.utc)
        self.assertEqual(parse_retry_after("Sat, 12 Dec 2026 10:02:00 GMT", now=now), 120)
        self.assertIsNone(parse_retry_after("soon"))

    def test_503_is_retried_once_then_succeeds(self) -> None:
        upstream = Upstream(Upstream.error(503, "SERVICE_UNAVAILABLE"), Upstream.ok(paid_ticket()))
        result = run_lookup(kyuucon(), upstream)
        self.assertTrue(result.valid)
        self.assertEqual(len(upstream.requests), 2)
        self.assertEqual(result.attempts, 2)

    def test_503_retry_is_bounded(self) -> None:
        upstream = Upstream(Upstream.error(503, "SERVICE_UNAVAILABLE"))
        result = run_lookup(kyuucon(), upstream)
        self.assertEqual(result.status, "UPSTREAM_ERROR")
        self.assertEqual(result.http_status, 503)
        self.assertEqual(len(upstream.requests), 2)

    def test_timeout_is_retried_once_and_signed_requests_get_a_fresh_nonce(self) -> None:
        upstream = Upstream(httpx.ReadTimeout("slow"), Upstream.ok(paid_ticket()))
        adapter = kyuucon({"hmac_enabled": True, "signing_secret": SIGNING_SECRET})
        result = run_lookup(adapter, upstream)
        self.assertTrue(result.valid)
        nonces = {r.headers["x-kyuu-nonce"] for r in upstream.requests}
        self.assertEqual(len(nonces), 2)

    def test_network_failure_twice_is_upstream_error(self) -> None:
        upstream = Upstream(httpx.ConnectError("down"))
        result = run_lookup(kyuucon(), upstream)
        self.assertEqual(result.status, "UPSTREAM_ERROR")
        self.assertIsNone(result.http_status)
        self.assertEqual(len(upstream.requests), 2)

    def test_redirect_is_not_followed(self) -> None:
        upstream = Upstream(httpx.Response(302, headers={"Location": "http://169.254.169.254/"}))
        result = run_lookup(kyuucon(), upstream)
        self.assertEqual(result.status, "UPSTREAM_ERROR")
        self.assertEqual(len(upstream.requests), 1)


# ============================================================================
# 4. Service: lock window, failure policy, audit rows (fake DB)
# ============================================================================
class FakeCursor:
    def __init__(self, log: list[tuple[str, tuple[Any, ...]]]) -> None:
        self.log = log

    def __enter__(self) -> "FakeCursor":
        return self

    def __exit__(self, *exc: Any) -> None:
        return None

    def execute(self, sql: str, params: tuple[Any, ...] = ()) -> None:
        self.log.append((" ".join(sql.split()), params))

    def fetchone(self) -> dict[str, Any]:
        return {"id": "00000000-0000-4000-8000-00000000abcd"}


class FakeConn:
    def __init__(self, log: list[tuple[str, tuple[Any, ...]]]) -> None:
        self.log = log

    def __enter__(self) -> "FakeConn":
        return self

    def __exit__(self, *exc: Any) -> None:
        return None

    def cursor(self) -> FakeCursor:
        return FakeCursor(self.log)

    def commit(self) -> None:
        self.log.append(("COMMIT", ()))


@contextmanager
def fake_db() -> Iterator[list[tuple[str, tuple[Any, ...]]]]:
    log: list[tuple[str, tuple[Any, ...]]] = []
    service_mod.set_connection_factory(lambda: FakeConn(log))
    try:
        yield log
    finally:
        service_mod.set_connection_factory(None)


@contextmanager
def upstream_transport(upstream: Callable[[httpx.Request], httpx.Response]) -> Iterator[None]:
    ticketing_http.set_transport_override(httpx.MockTransport(upstream))
    try:
        yield
    finally:
        ticketing_http.set_transport_override(None)


class ServicePolicyTests(unittest.TestCase):
    def verify(self, config: TicketingConfig, *, participant: dict[str, Any] | None = None, source="pos_pass_scan"):
        return TicketingVerificationService(resolver=public_resolver).verify_ticket_holder(
            event_id=EVENT_ID, ticket_code=RAW_CODE, trigger_source=source, participant=participant, config=config
        )

    def test_429_persists_locked_until_and_lock_short_circuits(self) -> None:
        upstream = Upstream(Upstream.error(429, "CLIENT_TEMP_LOCKED", **{"Retry-After": "900"}))
        with fake_db() as log, upstream_transport(upstream):
            before = datetime.now(timezone.utc)
            outcome = self.verify(make_config())
        self.assertEqual(outcome.status, "TEMP_LOCKED")
        self.assertFalse(outcome.allowed)
        lock_sql = [p for sql, p in log if sql.startswith("UPDATE public.event_ticketing_configs SET locked_until")]
        self.assertEqual(len(lock_sql), 1)
        locked_until = lock_sql[0][1]
        self.assertGreaterEqual(locked_until, before + timedelta(seconds=899))

        # While locked: no upstream call at all.
        upstream2 = Upstream(Upstream.ok(paid_ticket()))
        with fake_db(), upstream_transport(upstream2):
            outcome2 = self.verify(make_config(locked_until=locked_until))
        self.assertEqual(outcome2.status, "TEMP_LOCKED")
        self.assertEqual(upstream2.requests, [])
        self.assertGreater(outcome2.result.retry_after_seconds or 0, 800)

    def test_strict_policy_blocks_on_outage(self) -> None:
        with fake_db(), upstream_transport(Upstream(Upstream.error(503, "DOWN"))):
            outcome = self.verify(make_config(), participant={"id": "p1", "last_verified_at": datetime.now(timezone.utc)})
        self.assertFalse(outcome.allowed)
        self.assertEqual(outcome.status, "UPSTREAM_ERROR")

    def test_fail_open_only_for_previously_verified_pass(self) -> None:
        config = make_config(failure_policy="fail_open_if_checked_in")
        with fake_db(), upstream_transport(Upstream(Upstream.error(503, "DOWN"))):
            verified = self.verify(config, participant={"id": "p1", "last_verified_at": datetime.now(timezone.utc)})
            never = self.verify(config, participant={"id": "p2", "last_verified_at": None})
        self.assertTrue(verified.allowed)
        self.assertIn("verified before", verified.result.warning_message or "")
        self.assertFalse(never.allowed)

    def test_fail_open_never_overrides_a_rejected_ticket(self) -> None:
        config = make_config(failure_policy="fail_open_if_checked_in")
        result = asyncio.run(self._lookup_unpaid(config))
        allowed, _ = decide(result, config, {"id": "p1", "last_verified_at": datetime.now(timezone.utc)})
        self.assertFalse(allowed)

    async def _lookup_unpaid(self, config: TicketingConfig):
        upstream = Upstream(Upstream.ok(paid_ticket(valid=False, ticketStatus="UNPAID")))
        async with httpx.AsyncClient(transport=httpx.MockTransport(upstream)) as client:
            return await TicketingVerificationService(resolver=public_resolver).lookup(client, config, RAW_CODE)

    def test_audit_row_is_masked_and_snapshot_updated(self) -> None:
        with fake_db() as log, upstream_transport(Upstream(Upstream.ok(paid_ticket()))):
            outcome = self.verify(make_config(), participant={"id": "p1", "last_verified_at": None})
        self.assertTrue(outcome.allowed)
        self.assertEqual(outcome.ticket_code_masked, "***-0001")
        insert = next(p for sql, p in log if sql.startswith("INSERT INTO public.ticket_verification_logs"))
        self.assertIn("***-0001", insert)
        self.assertIn("req_hdr_1", insert)
        self.assertNotIn(RAW_CODE, json.dumps([str(x) for x in insert]))
        snapshot = next(p for sql, p in log if sql.startswith("UPDATE public.event_participants"))
        self.assertEqual(snapshot[0], "Akira Kazama")


# ============================================================================
# 5. SSRF guard
# ============================================================================
class SsrfTests(unittest.TestCase):
    def check(self, url: str, *, require_https: bool = True, resolver=public_resolver) -> None:
        asyncio.run(ensure_public_url(url, require_https=require_https, resolver=resolver))

    def test_rejects_unsafe_urls(self) -> None:
        bad = [
            "http://kyuucon-api.jagadsaga.group/v1/x",  # KYUUCON is https only
            "https://localhost/lookup",
            "https://127.0.0.1/lookup",
            "https://10.0.0.5/lookup",
            "https://169.254.169.254/latest/meta-data",
            "https://[::1]/lookup",
            "https://user:pass@example.com/lookup",
            "https://intranet.local/lookup",
            "ftp://example.com/x",
            "not a url",
        ]
        for url in bad:
            with self.subTest(url=url):
                with self.assertRaises(TicketingConfigError):
                    self.check(url)

    def test_rejects_hostname_resolving_to_private_ip(self) -> None:
        async def rebinding(host: str, port: int) -> list[str]:
            return ["93.184.215.14", "192.168.1.20"]

        with self.assertRaises(TicketingConfigError):
            self.check("https://tickets.example.com/lookup", resolver=rebinding)

    def test_accepts_public_https(self) -> None:
        self.check(ENDPOINT)
        self.check("http://tickets.example.com/x", require_https=False)

    def test_production_forces_https(self) -> None:
        with mock.patch.dict(os.environ, {"APP_ENV": "production"}):
            with self.assertRaises(TicketingConfigError):
                check_url_shape("http://tickets.example.com/x", require_https=False)

    def test_adapter_refuses_private_endpoint_before_sending(self) -> None:
        async def private(host: str, port: int) -> list[str]:
            return ["10.1.2.3"]

        upstream = Upstream(Upstream.ok(paid_ticket()))
        service = TicketingVerificationService(resolver=private)

        async def go():
            async with httpx.AsyncClient(transport=httpx.MockTransport(upstream)) as client:
                return await service.lookup(client, make_config(), RAW_CODE)

        result = asyncio.run(go())
        self.assertEqual(result.status, "UPSTREAM_ERROR")
        self.assertEqual(upstream.requests, [])


# ============================================================================
# 6. Redaction
# ============================================================================
class RedactionTests(unittest.TestCase):
    def test_mask(self) -> None:
        self.assertEqual(mask_ticket_code("KYC26-VALID-0001"), "***-0001")
        self.assertEqual(mask_ticket_code("ab-12"), "***-12")
        self.assertEqual(mask_ticket_code("x"), "***")

    def test_raw_code_and_credentials_never_reach_logs(self) -> None:
        stream = io.StringIO()
        handler = logging.StreamHandler(stream)
        handler.setLevel(logging.DEBUG)
        root = logging.getLogger()
        old_level = root.level
        root.addHandler(handler)
        root.setLevel(logging.DEBUG)
        try:
            scenarios = [
                Upstream(Upstream.ok(paid_ticket())),
                Upstream(Upstream.error(404, "TICKET_NOT_FOUND")),
                Upstream(Upstream.error(429, "CLIENT_TEMP_LOCKED", **{"Retry-After": "60"})),
                Upstream(Upstream.error(503, "DOWN")),
                Upstream(httpx.ConnectError(f"boom Bearer {API_KEY}")),
            ]
            config = make_config(hmac_enabled=True, signing_secret=SIGNING_SECRET)
            outcomes = []
            for upstream in scenarios:
                with fake_db() as log, upstream_transport(upstream):
                    outcomes.append(
                        TicketingVerificationService(resolver=public_resolver).verify_ticket_holder(
                            event_id=EVENT_ID, ticket_code=RAW_CODE, trigger_source="admin_test", config=config
                        )
                    )
                    for sql, params in log:
                        blob = sql + json.dumps([str(p) for p in params])
                        self.assertNotIn(RAW_CODE, blob)
                        self.assertNotIn(API_KEY, blob)
                        self.assertNotIn(SIGNING_SECRET, blob)
            # A careless log line is still scrubbed by the filter.
            logging.getLogger("rallypos.ticketing").warning("debug Authorization: Bearer %s sig v1=%s", API_KEY, "ab" * 32)
        finally:
            root.removeHandler(handler)
            root.setLevel(old_level)
        text = stream.getvalue()
        self.assertNotIn(RAW_CODE, text)
        self.assertNotIn(API_KEY, text)
        self.assertNotIn(SIGNING_SECRET, text)
        self.assertNotIn("Bearer kyk", text)
        for outcome in outcomes:
            self.assertNotIn(RAW_CODE, repr(outcome))
            self.assertNotIn(API_KEY, repr(outcome))
        self.assertNotIn(API_KEY, repr(config))
        self.assertNotIn(SIGNING_SECRET, repr(config))

    def test_scrub_helpers(self) -> None:
        self.assertEqual(scrub("Authorization: Bearer abc.def"), "Authorization: [REDACTED]")
        self.assertNotIn("deadbeef", scrub("X-Kyuu-Signature=v1=" + "deadbeef" * 8))
        record = logging.LogRecord("x", logging.INFO, __file__, 1, "token Bearer %s", ("secret123",), None)
        RedactingFilter().filter(record)
        self.assertNotIn("secret123", record.getMessage())


# ============================================================================
# 7. Custom REST adapter + dot paths
# ============================================================================
CUSTOM_SPEC = {
    "method": "POST",
    "url_template": "https://tickets.example.com/v2/check",
    "headers": {"X-Api-Key": "{api_key}"},
    "body_template": {"code": "{ticket_code}", "meta": {"source": "rallypos"}},
    "response_mapping": {
        "valid": "result.ok",
        "ticket_status": "result.state",
        "holder_name": "result.attendee.fullName",
        "event_id": "result.pass.id",
        "event_title": "result.pass.name",
        "request_id": "trace",
    },
    "status_rules": {"paid_values": ["paid"], "unpaid_values": ["pending"]},
}


class CustomRestTests(unittest.TestCase):
    def adapter(self, spec: dict[str, Any] | None = None, **overrides: Any) -> CustomRestAdapter:
        config = make_config(
            provider_type="custom_rest",
            endpoint_url="https://tickets.example.com/v2/check",
            custom_adapter_config=spec or CUSTOM_SPEC,
            **overrides,
        )
        return CustomRestAdapter(config, resolver=public_resolver)

    def test_maps_response_with_dot_paths(self) -> None:
        body = {
            "trace": "t-77",
            "result": {
                "ok": True,
                "state": "PAID",
                "attendee": {"fullName": "Mina Ashido"},
                "pass": {"id": "fest-day1", "name": "Day 1"},
            },
        }
        upstream = Upstream(httpx.Response(200, json=body))
        result = run_lookup(self.adapter(accepted_event_ids=("fest-day1",)), upstream)
        self.assertTrue(result.valid)
        self.assertEqual(result.holder_name, "Mina Ashido")
        self.assertEqual(result.upstream_request_id, "t-77")
        req = upstream.requests[0]
        self.assertEqual(req.headers["x-api-key"], API_KEY)
        self.assertNotIn("authorization", req.headers)
        self.assertEqual(json.loads(req.content), {"code": RAW_CODE, "meta": {"source": "rallypos"}})

    def test_status_rules_and_pass_mismatch(self) -> None:
        pending = {"result": {"ok": False, "state": "pending"}}
        self.assertEqual(run_lookup(self.adapter(), Upstream(httpx.Response(200, json=pending))).status, "UNPAID")
        wrong = {"result": {"ok": True, "state": "paid", "pass": {"id": "fest-day3"}}}
        result = run_lookup(self.adapter(accepted_event_ids=("fest-day1", "fest-day2")), Upstream(httpx.Response(200, json=wrong)))
        self.assertEqual(result.status, "PASS_MISMATCH")

    def test_get_with_url_encoded_code(self) -> None:
        spec = {**CUSTOM_SPEC, "method": "GET", "url_template": "https://tickets.example.com/t/{ticket_code}?e={event_id}"}
        spec.pop("body_template")
        upstream = Upstream(httpx.Response(200, json={"result": {"ok": True, "state": "paid"}}))
        run_lookup(self.adapter(spec, accepted_event_ids=("d1",)), upstream)
        self.assertEqual(str(upstream.requests[0].url), f"https://tickets.example.com/t/{RAW_CODE}?e=d1")
        self.assertEqual(upstream.requests[0].content, b"")

    def test_spec_validation_blocks_unsafe_templates(self) -> None:
        bad_specs = [
            {**CUSTOM_SPEC, "url_template": "https://{ticket_code}.evil.example/x"},
            {**CUSTOM_SPEC, "headers": {"Host": "internal"}},
            {**CUSTOM_SPEC, "headers": {"X-Evil": "a\r\nInjected: 1"}},
            {**CUSTOM_SPEC, "body_template": {"key": "{api_key}"}},
            {**CUSTOM_SPEC, "body_template": {"x": "{__class__}"}},
            {**CUSTOM_SPEC, "response_mapping": {"holder_name": "a.b"}},
            {**CUSTOM_SPEC, "response_mapping": {"valid": "a..b"}},
            {**CUSTOM_SPEC, "response_mapping": {"valid": "a[0]"}},
            {**CUSTOM_SPEC, "extra": True},
        ]
        for spec in bad_specs:
            with self.subTest(spec=str(spec)[:80]):
                with self.assertRaises(ValueError):
                    parse_custom_adapter_config(spec)

    def test_dot_path_extractor_is_data_only(self) -> None:
        doc = {"a": {"b": [{"c": 1}, {"c": 2}]}, "x": "s"}
        self.assertEqual(extract(doc, "a.b.1.c"), 2)
        self.assertIsNone(extract(doc, "a.b.9.c"))
        self.assertIsNone(extract(doc, "x.upper"))
        self.assertIsNone(extract(doc, "missing.path"))
        with self.assertRaises(ValueError):
            validate_dot_path("__import__('os')")


# ============================================================================
# 8. Mock adapter, crypto
# ============================================================================
class MockAndCryptoTests(unittest.TestCase):
    def lookup(self, code: str, **overrides: Any):
        adapter = MockTicketingAdapter(make_config(provider_type="mock", api_key=None, **overrides))

        async def go():
            async with httpx.AsyncClient() as client:
                return await adapter.lookup(client, code)

        return asyncio.run(go())

    def test_mock_codes(self) -> None:
        accepted = {"accepted_event_ids": ("kyuucon-presale-day1", "kyuucon-presale-day2", "kyuucon-presale-2day")}
        expected = {
            "KYC26-VALID-0001": ("VALID", "Akira Kazama"),
            "KYC26-UNASSIGNED-0002": ("VALID", None),
            "KYC26-UNPAID-0003": ("UNPAID", None),
            "KYC26-NOTFOUND-404": ("NOT_FOUND", None),
            "KYC26-WRONGDAY-0004": ("PASS_MISMATCH", "Rin Tohsaka"),
            "KYC26-INACTIVE-0005": ("INACTIVE", None),
            "KYC26-OUTAGE-0503": ("UPSTREAM_ERROR", None),
        }
        for code, (status, holder) in expected.items():
            with self.subTest(code=code):
                result = self.lookup(code, **accepted)
                self.assertEqual(result.status, status)
                self.assertEqual(result.holder_name, holder)
        self.assertEqual(self.lookup("KYC26-VALID-0001").upstream_request_id[:5], "mock-")
        self.assertEqual(self.lookup("KYC26-VALID-0001", hmac_enabled=True, signing_secret="demo-secret").status, "VALID")

    def test_secret_roundtrip_and_env_key_allowlist(self) -> None:
        with mock.patch.dict(os.environ, {"TICKETING_MASTER_KEY": "unit-test-master-passphrase-0123456789"}):
            token = encrypt_secret(API_KEY)
            self.assertNotIn(API_KEY, token)
            self.assertEqual(decrypt_secret(token), API_KEY)
        for bad in ["JWT_SECRET", "DATABASE_URL", "TICKETING_MASTER_KEY", "kyuucon_api_key", "KYUUCON"]:
            with self.subTest(name=bad):
                with self.assertRaises(ValueError):
                    validate_secret_env_key(bad)
        self.assertEqual(validate_secret_env_key("KYUUCON_API_KEY"), "KYUUCON_API_KEY")


if __name__ == "__main__":
    unittest.main()
