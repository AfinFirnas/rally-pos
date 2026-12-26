"""Phase 21 without a database: settings, codes, the email itself, SMTP errors
and the closed Google sign-in."""

from __future__ import annotations

import asyncio
import dataclasses
import logging
import smtplib
import time
from typing import Any
from unittest import mock

import pytest
from fastapi.testclient import TestClient

from app import config
from app.database import get_db
from app.identity import email_otp
from app.identity.routes import google
from app.main import app
from app.services import email_service

PASSWORD = "abcdefghijklmnop"
SMTP_ENV = {
    "EMAIL_DELIVERY_MODE": "smtp",
    "SMTP_USERNAME": "booth@gmail.example",
    "SMTP_APP_PASSWORD": "abcd efgh ijkl mnop",
    "SMTP_FROM_NAME": "RallyPOS",
    "SMTP_FROM_EMAIL": "",
    "SMTP_PORT": "465",
    "SMTP_SECURITY": "",
}


def email_settings(monkeypatch: pytest.MonkeyPatch, app_env: str = "test", **env: str) -> config.EmailSettings:
    for name, value in {**SMTP_ENV, **env}.items():
        monkeypatch.setenv(name, value)
    return config._load_email(app_env)


def use(monkeypatch: pytest.MonkeyPatch, email: config.EmailSettings) -> None:
    monkeypatch.setattr(email_service, "settings", dataclasses.replace(config.settings, email=email))


def send(code: str = "012345") -> None:
    asyncio.run(email_service.send_verification_code(to="fan@mail.example", code=code, expires_in_minutes=10))


# ------------------------------------------------------------------ settings
def test_delivery_mode_defaults(monkeypatch: pytest.MonkeyPatch) -> None:
    assert config.settings.email.mode == "console"  # this test run can never send an email
    assert email_settings(monkeypatch, "development", EMAIL_DELIVERY_MODE="").mode == "console"
    assert email_settings(monkeypatch, "production", EMAIL_DELIVERY_MODE="").mode == "smtp"


def test_codes_never_reach_a_production_log(monkeypatch: pytest.MonkeyPatch) -> None:
    for env in ("production", "staging", "unset"):
        with pytest.raises(config.InsecureConfigError):
            email_settings(monkeypatch, env, EMAIL_DELIVERY_MODE="console")
    with pytest.raises(config.InsecureConfigError):
        email_settings(monkeypatch, EMAIL_DELIVERY_MODE="carrier-pigeon")


def test_smtp_settings(monkeypatch: pytest.MonkeyPatch) -> None:
    ssl_mode = email_settings(monkeypatch, SMTP_PORT="465")
    assert (ssl_mode.smtp_host, ssl_mode.smtp_security) == ("smtp.gmail.com", "ssl")
    assert ssl_mode.smtp_app_password == PASSWORD  # as Google shows it, without the spaces
    assert ssl_mode.from_email == "booth@gmail.example"
    assert email_settings(monkeypatch, SMTP_PORT="587").smtp_security == "starttls"
    assert email_settings(monkeypatch, SMTP_PORT="2465", SMTP_SECURITY="ssl").smtp_security == "ssl"
    with pytest.raises(config.InsecureConfigError):
        email_settings(monkeypatch, SMTP_SECURITY="none")
    assert PASSWORD not in repr(ssl_mode) and "booth@gmail.example" not in repr(ssl_mode)
    assert email_settings(monkeypatch, SMTP_APP_PASSWORD="").missing == ("SMTP_APP_PASSWORD",)


# --------------------------------------------------------------------- codes
def test_codes_are_six_digits_and_only_stored_as_a_keyed_hash() -> None:
    with mock.patch.object(email_otp.secrets, "randbelow", return_value=42) as randbelow:
        assert email_otp.generate_otp() == "000042"
    randbelow.assert_called_once_with(1_000_000)
    hashed = email_otp.hash_otp("a@b.id", "000042")
    assert len(hashed) == 64 and "000042" not in hashed
    assert hashed != email_otp.hash_otp("c@b.id", "000042")
    with mock.patch.object(
        email_otp, "settings", dataclasses.replace(config.settings, jwt_secret="another secret" * 4)
    ):
        assert hashed != email_otp.hash_otp("a@b.id", "000042")


def test_a_verification_token_is_no_session() -> None:
    from fastapi import HTTPException

    from app.identity.tokens import create_access_token, decode_access_token

    token = email_otp.create_verification_token("some-user")
    assert email_otp.verification_token_user_id(token) == "some-user"
    with pytest.raises(HTTPException):
        decode_access_token(token)
    session = create_access_token({"id": "some-user", "email": "a@b.id"})
    assert email_otp.verification_token_user_id(session) is None
    assert email_otp.verification_token_user_id("nonsense") is None


# --------------------------------------------------------------------- email
def test_the_email_says_everything_in_both_formats(monkeypatch: pytest.MonkeyPatch) -> None:
    message = email_service.build_verification_email(
        email_settings(monkeypatch), to="fan@mail.example", code="012345", expires_in_minutes=10
    )
    assert message["From"] == "RallyPOS <booth@gmail.example>"
    assert message["To"] == "fan@mail.example"
    assert "012345" in message["Subject"]
    for kind in ("plain", "html"):
        body = message.get_body((kind,))
        assert body is not None
        text = body.get_content()
        assert "012345" in text and "10 minutes" in text, kind
    assert PASSWORD not in message.as_string()


def test_the_password_reset_email_is_another_one(monkeypatch: pytest.MonkeyPatch, smtp: type[FakeSmtp]) -> None:
    config_ = email_settings(monkeypatch)
    message = email_service.build_password_reset_email(config_, to="fan@mail.example", code="012345", expires_in_minutes=10)
    assert message["Subject"] == "012345 is your RallyPOS password reset code"
    for kind in ("plain", "html"):
        text = message.get_body((kind,)).get_content()
        assert "012345" in text and "10 minutes" in text and "choose a new password" in text, kind
        assert "did not ask to reset" in text and "finish signing in" not in text, kind
    use(monkeypatch, config_)
    asyncio.run(email_service.send_password_reset_code(to="fan@mail.example", code="012345", expires_in_minutes=10))
    assert smtp.log[-2:] == [("send", "fan@mail.example"), "quit"]


class FakeSmtp:
    """Stands in for smtplib.SMTP and SMTP_SSL and records the conversation."""

    log: list[Any] = []
    error: Exception | None = None

    def __init__(self, host: str, port: int, *, timeout: float, context: Any = None) -> None:
        self.log.append(("connect", type(self).__name__, host, port, timeout, context is not None))

    def __enter__(self) -> "FakeSmtp":
        return self

    def __exit__(self, *_: Any) -> None:
        self.log.append("quit")

    def starttls(self, *, context: Any) -> None:
        self.log.append("starttls")

    def login(self, username: str, password: str) -> None:
        self.log.append(("login", username, password))
        if self.error:
            raise self.error

    def send_message(self, message: Any) -> None:
        self.log.append(("send", message["To"]))


class FakeSmtpSsl(FakeSmtp):
    pass


@pytest.fixture
def smtp(monkeypatch: pytest.MonkeyPatch) -> type[FakeSmtp]:
    monkeypatch.setattr(FakeSmtp, "log", [])
    monkeypatch.setattr(FakeSmtp, "error", None)
    monkeypatch.setattr(smtplib, "SMTP", FakeSmtp)
    monkeypatch.setattr(smtplib, "SMTP_SSL", FakeSmtpSsl)
    return FakeSmtp


def test_sending_with_ssl_and_with_starttls(monkeypatch: pytest.MonkeyPatch, smtp: type[FakeSmtp]) -> None:
    login, sent = ("login", "booth@gmail.example", PASSWORD), ("send", "fan@mail.example")
    use(monkeypatch, email_settings(monkeypatch, SMTP_PORT="465"))
    send()
    assert smtp.log == [("connect", "FakeSmtpSsl", "smtp.gmail.com", 465, 10.0, True), login, sent, "quit"]
    smtp.log.clear()
    use(monkeypatch, email_settings(monkeypatch, SMTP_PORT="587"))
    send()
    assert smtp.log == [
        ("connect", "FakeSmtp", "smtp.gmail.com", 587, 10.0, False), "starttls", login, sent, "quit"
    ]


@pytest.mark.parametrize(
    "error",
    [
        smtplib.SMTPAuthenticationError(535, b"5.7.8 booth@gmail.example: Username and Password not accepted"),
        smtplib.SMTPServerDisconnected("gone"),
        ConnectionRefusedError("refused"),
        TimeoutError("slow"),
    ],
)
def test_a_refused_email_leaks_nothing(
    monkeypatch: pytest.MonkeyPatch, smtp: type[FakeSmtp], caplog: pytest.LogCaptureFixture, error: Exception
) -> None:
    use(monkeypatch, email_settings(monkeypatch))
    monkeypatch.setattr(smtp, "error", error)
    with caplog.at_level(logging.DEBUG), pytest.raises(email_service.EmailDeliveryError) as caught:
        send("987654")
    assert caught.value.__suppress_context__
    said = caplog.text + str(caught.value)
    assert type(error).__name__ in said
    for secret in (PASSWORD, "booth@gmail.example", "fan@mail.example", "987654"):
        assert secret not in said


def test_a_silent_server_is_given_up_on(monkeypatch: pytest.MonkeyPatch) -> None:
    use(monkeypatch, email_settings(monkeypatch))
    monkeypatch.setattr(email_service, "SEND_TIMEOUT_SECONDS", 0.05)
    monkeypatch.setattr(email_service, "_send_smtp", lambda *_: time.sleep(0.5))
    with pytest.raises(email_service.EmailDeliveryError):
        send()


def test_missing_settings_are_named_and_disabled_sends_nothing(
    monkeypatch: pytest.MonkeyPatch, smtp: type[FakeSmtp], caplog: pytest.LogCaptureFixture
) -> None:
    for env in ({"SMTP_APP_PASSWORD": ""}, {"EMAIL_DELIVERY_MODE": "disabled"}):
        use(monkeypatch, email_settings(monkeypatch, **env))
        assert not email_service.can_send()
        with pytest.raises(email_service.EmailDeliveryError):
            send()
    assert "SMTP_APP_PASSWORD" in caplog.text
    assert smtp.log == []


# -------------------------------------------------------------------- Google
GOOGLE_ROUTES = [
    ("GET", "/api/auth/google"),
    ("GET", "/api/auth/google/start"),
    ("POST", "/api/auth/google/start"),
    ("GET", "/api/auth/google/callback?code=x&state=y"),
]


@pytest.mark.parametrize(("method", "path"), GOOGLE_ROUTES)
def test_google_sign_in_is_closed(monkeypatch: pytest.MonkeyPatch, method: str, path: str) -> None:
    app.dependency_overrides[get_db] = lambda: pytest.fail("no database needed to say no")
    try:
        client = TestClient(app, follow_redirects=False)
        assert config.settings.google_sso_enabled is False
        answer = client.request(method, path)
        assert (answer.status_code, answer.json()["code"]) == (404, "GOOGLE_SSO_DISABLED")
        assert "token" not in answer.json()
        # Switched on it still signs nobody in: there is no Google sign-in behind it.
        monkeypatch.setattr(google, "settings", dataclasses.replace(config.settings, google_sso_enabled=True))
        assert client.request(method, path).status_code == 501
    finally:
        app.dependency_overrides.pop(get_db, None)


def test_google_flag_is_off_unless_set(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("ENABLE_GOOGLE_SSO")
    assert config.load_settings().google_sso_enabled is False
    monkeypatch.setenv("ENABLE_GOOGLE_SSO", "true")
    assert config.load_settings().google_sso_enabled is True
