"""Mock KYUUCON authorize screen (development only).

Served only when APP_ENV is a development environment and
KYUUCON_SSO_MODE=mock; 404 everywhere else. It issues a one-time code bound
to the PKCE challenge, exactly like KYUUCON's real screen would.
"""

from __future__ import annotations

import html
from pathlib import Path
from string import Template
from urllib.parse import parse_qs, urlencode

from fastapi import APIRouter, HTTPException, Request, status
from fastapi.responses import HTMLResponse, RedirectResponse

from ...config import settings
from ..kyuucon import mock_provider as mock
from ..kyuucon.errors import SsoError
from .kyuucon import NO_STORE_HEADERS

router = APIRouter(prefix="/kyuucon/mock", include_in_schema=False)

MOCK_AUTHORIZE_ACTION = "/api/auth/kyuucon/mock/authorize"
DENY_CHOICE = "__deny__"
CUSTOM_CHOICE = "custom"
_MAX_FORM_BYTES = 8192
_AUTHORIZE_PARAMS = ("client_id", "redirect_uri", "state", "code_challenge", "code_challenge_method", "nonce", "scope")
_PAGE = Template((Path(__file__).resolve().parents[1] / "kyuucon" / "mock_authorize.html").read_text(encoding="utf-8"))


def _require_mock() -> None:
    sso = settings.kyuucon_sso
    if not (sso.enabled and sso.mock_allowed):
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Not found.")


def _check_authorize_params(params: dict[str, str]) -> None:
    sso = settings.kyuucon_sso
    challenge = params.get("code_challenge", "")
    if (
        params.get("client_id") != sso.client_id
        or params.get("redirect_uri") != sso.redirect_uri
        or params.get("code_challenge_method") != "S256"
        or not (43 <= len(challenge) <= 128)
        or not params.get("state")
        or not params.get("nonce")
    ):
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="invalid_request")


def _redirect_back(redirect_uri: str, query: dict[str, str]) -> RedirectResponse:
    return RedirectResponse(
        f"{redirect_uri}?{urlencode(query)}", status_code=status.HTTP_303_SEE_OTHER, headers=NO_STORE_HEADERS
    )


def _render_page(params: dict[str, str]) -> str:
    hidden = "".join(
        f'<input type="hidden" name="{k}" value="{html.escape(v, quote=True)}">' for k, v in params.items()
    )
    accounts = "".join(_account_button(account, hidden) for account in mock.MOCK_ACCOUNTS)
    return _PAGE.substitute(
        scope=html.escape(params["scope"]), accounts=accounts, hidden=hidden, action=MOCK_AUTHORIZE_ACTION
    )


def _account_button(account: mock.MockAccount, hidden: str) -> str:
    badge_class, badge_text = ("ok", "verified") if account.email_verified else ("no", "unverified")
    return (
        f'<form method="post" action="{MOCK_AUTHORIZE_ACTION}" class="acct">{hidden}'
        f'<button type="submit" name="account" value="{html.escape(account.sub, quote=True)}">'
        f'<span class="n">{html.escape(account.name)}</span>'
        f'<span class="v {badge_class}">{badge_text}</span>'
        f'<div class="e">{html.escape(account.email)}</div><div class="h">{html.escape(account.hint)}</div>'
        "</button></form>"
    )


@router.get("/authorize", response_class=HTMLResponse)
def kyuucon_mock_authorize(request: Request) -> HTMLResponse:
    _require_mock()
    params = {k: request.query_params.get(k, "") for k in _AUTHORIZE_PARAMS}
    if request.query_params.get("response_type") != "code":
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="unsupported_response_type")
    _check_authorize_params(params)
    # form-action covers the whole redirect chain (callback -> SPA), so the
    # SPA origin must be allowed too.
    csp = (
        "default-src 'none'; style-src 'unsafe-inline'; "
        f"form-action 'self' {settings.kyuucon_sso.frontend_url}; frame-ancestors 'none'"
    )
    return HTMLResponse(
        _render_page(params),
        headers={**NO_STORE_HEADERS, "X-Frame-Options": "DENY", "Content-Security-Policy": csp},
    )


@router.post("/authorize")
async def kyuucon_mock_approve(request: Request) -> RedirectResponse:
    """The mock screen's choice: issue a one-time code bound to the PKCE
    challenge and send the browser back to the callback (like KYUUCON would)."""
    _require_mock()
    body = (await request.body())[:_MAX_FORM_BYTES].decode("utf-8", errors="replace")
    form = {k: v[0] for k, v in parse_qs(body).items()}
    params = {k: form.get(k, "") for k in _AUTHORIZE_PARAMS}
    _check_authorize_params(params)
    redirect_uri = params["redirect_uri"]

    choice = form.get("account", "")
    if choice == DENY_CHOICE:
        return _redirect_back(redirect_uri, {"error": "access_denied", "state": params["state"]})
    account = _chosen_account(choice, form)
    code = mock.mock_provider.issue_code(
        client_id=params["client_id"],
        redirect_uri=redirect_uri,
        code_challenge=params["code_challenge"],
        nonce=params["nonce"],
        account=account,
    )
    return _redirect_back(redirect_uri, {"code": code, "state": params["state"]})


def _chosen_account(choice: str, form: dict[str, str]) -> mock.MockAccount:
    if choice == CUSTOM_CHOICE:
        try:
            return mock.mock_account_from_form(
                form.get("name", ""), form.get("email", ""), form.get("email_verified") == "1"
            )
        except SsoError as exc:
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc)) from exc
    account = next((a for a in mock.MOCK_ACCOUNTS if a.sub == choice), None)
    if account is None:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Unknown mock account.")
    return account
