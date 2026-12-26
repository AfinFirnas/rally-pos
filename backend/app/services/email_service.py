"""Sends one-time codes by email: to verify an address (Phase 21) and to reset a
password (Phase 23).

EMAIL_DELIVERY_MODE
    smtp       a real email, e.g. through Gmail with an App Password
    console    development and tests: the code is written to the server log
    disabled   nothing is sent and sign-up is closed

Never logged: the App Password, the account it belongs to, and (outside
console mode) the code or the address it goes to.
"""

from __future__ import annotations

import asyncio
import logging
import smtplib
import ssl
from collections.abc import Callable
from email.message import EmailMessage
from email.utils import formataddr, formatdate, make_msgid

from ..config import EmailSettings, settings

logger = logging.getLogger("rallypos.email")

SEND_TIMEOUT_SECONDS = 10.0


class EmailDeliveryError(Exception):
    """The email did not leave. The reason is in the log, without secrets."""


def can_send() -> bool:
    """Whether this server is set up to send email. Logs what is missing."""
    config = settings.email
    if config.can_send:
        return True
    if config.mode == "disabled":
        logger.error("Email is switched off (EMAIL_DELIVERY_MODE=disabled): nobody can sign up.")
    else:
        logger.error("Email is not set up. Missing in backend/.env: %s", ", ".join(config.missing))
    return False


async def send_verification_code(*, to: str, code: str, expires_in_minutes: int) -> None:
    """Send one code. Raises EmailDeliveryError after SEND_TIMEOUT_SECONDS at the latest."""
    await _send_code(build_verification_email, "Verification", to, code, expires_in_minutes)


async def send_password_reset_code(*, to: str, code: str, expires_in_minutes: int) -> None:
    """The same for a code that lets its reader choose a new password."""
    await _send_code(build_password_reset_email, "Password reset", to, code, expires_in_minutes)


async def _send_code(
    build: Callable[..., EmailMessage], kind: str, to: str, code: str, expires_in_minutes: int
) -> None:
    config = settings.email
    if not can_send():
        raise EmailDeliveryError("not configured")
    if config.mode == "console":
        logger.warning("[EMAIL_DELIVERY_MODE=console] %s code for %s: %s", kind, to, code)
        return
    message = build(config, to=to, code=code, expires_in_minutes=expires_in_minutes)
    try:
        # smtplib blocks, and its own timeout is per network step: this one is for all of them.
        await asyncio.wait_for(asyncio.to_thread(_send_smtp, config, message), SEND_TIMEOUT_SECONDS)
    except (smtplib.SMTPException, OSError, ValueError) as exc:  # OSError includes timeouts and TLS errors
        smtp_code = getattr(exc, "smtp_code", None)
        logger.error("%s email not sent: %s%s", kind, type(exc).__name__, f" ({smtp_code})" if smtp_code else "")
        if isinstance(exc, smtplib.SMTPAuthenticationError):
            logger.error("The SMTP server refused SMTP_USERNAME / SMTP_APP_PASSWORD (see backend/README.md).")
        # `from None`: the server's reply can quote the account.
        raise EmailDeliveryError(type(exc).__name__) from None


def _send_smtp(config: EmailSettings, message: EmailMessage) -> None:
    context = ssl.create_default_context()
    server: smtplib.SMTP
    if config.smtp_security == "ssl":
        server = smtplib.SMTP_SSL(
            config.smtp_host, config.smtp_port, timeout=SEND_TIMEOUT_SECONDS, context=context
        )
    else:
        server = smtplib.SMTP(config.smtp_host, config.smtp_port, timeout=SEND_TIMEOUT_SECONDS)
    with server:
        if config.smtp_security == "starttls":
            server.starttls(context=context)
        server.login(config.smtp_username, config.smtp_app_password)
        server.send_message(message)


def build_verification_email(
    config: EmailSettings, *, to: str, code: str, expires_in_minutes: int
) -> EmailMessage:
    return _code_email(
        config,
        to=to,
        code=code,
        subject=f"{code} is your RallyPOS code",
        text=(
            f"Your RallyPOS verification code is: {code}\n\n"
            f"Enter it in the app to finish signing in. It works once and expires in {expires_in_minutes} minutes.\n\n"
            "Never share this code. RallyPOS staff and booths will not ask for it.\n"
            "If you did not sign up for RallyPOS, you can ignore this email.\n"
        ),
        title="Verify your email",
        intro="Enter this code in the app to finish signing in:",
        minutes=expires_in_minutes,
        not_you="If you did not sign up for RallyPOS, you can ignore this email.",
    )


def build_password_reset_email(
    config: EmailSettings, *, to: str, code: str, expires_in_minutes: int
) -> EmailMessage:
    return _code_email(
        config,
        to=to,
        code=code,
        subject=f"{code} is your RallyPOS password reset code",
        text=(
            f"Your RallyPOS password reset code is: {code}\n\n"
            f"Enter it in the app to choose a new password. It works once and expires in {expires_in_minutes} minutes.\n\n"
            "Never share this code: whoever has it can take over your account. RallyPOS staff and booths will not ask for it.\n"
            "If you did not ask to reset your password, ignore this email. Your password stays the same.\n"
        ),
        title="Reset your password",
        intro="Enter this code in the app to choose a new password:",
        minutes=expires_in_minutes,
        not_you="If you did not ask to reset your password, ignore this email. Your password stays the same.",
    )


def _code_email(
    config: EmailSettings, *, to: str, code: str, subject: str, text: str, title: str, intro: str, minutes: int,
    not_you: str,
) -> EmailMessage:
    message = EmailMessage()
    message["Subject"] = subject
    message["From"] = formataddr((config.from_name, config.from_email))
    message["To"] = to
    message["Date"] = formatdate()
    message["Message-ID"] = make_msgid(domain=config.from_email.rpartition("@")[2] or None)
    message.set_content(text)
    message.add_alternative(
        _HTML.format(code=code, title=title, intro=intro, minutes=minutes, not_you=not_you), subtype="html"
    )
    return message


# Inline styles and a table: the only layout every mail app shows the same way.
_HTML = """\
<!doctype html>
<html lang="en">
  <body style="margin:0;padding:24px;background:#f4f5f7;font-family:Arial,Helvetica,sans-serif;color:#1c2333;">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0">
      <tr>
        <td align="center">
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0"
                 style="max-width:440px;background:#ffffff;border:1px solid #dfe3ea;border-radius:12px;">
            <tr>
              <td style="padding:28px;">
                <p style="margin:0 0 4px;font-size:14px;font-weight:bold;">RallyPOS</p>
                <h1 style="margin:0 0 16px;font-size:20px;">{title}</h1>
                <p style="margin:0 0 16px;font-size:15px;line-height:1.5;">
                  {intro}
                </p>
                <p style="margin:0 0 16px;padding:16px;background:#f4f5f7;border-radius:8px;text-align:center;
                          font-family:'Courier New',monospace;font-size:32px;font-weight:bold;letter-spacing:8px;">{code}</p>
                <p style="margin:0 0 16px;font-size:15px;line-height:1.5;">
                  It works once and expires in {minutes} minutes.
                </p>
                <p style="margin:0;font-size:13px;line-height:1.5;color:#5b6478;">
                  Never share this code. RallyPOS staff and booths will not ask for it.
                  {not_you}
                </p>
              </td>
            </tr>
          </table>
        </td>
      </tr>
    </table>
  </body>
</html>
"""
