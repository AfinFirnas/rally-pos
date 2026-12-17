"""'Continue with KYUUCON' SSO client.

    errors.py         SsoError and the user-facing messages
    pkce.py           RFC 7636 S256 helpers
    service.py        login state, code exchange, id_token checks, tickets,
                      account resolution (the production flow)
    mock_provider.py  dev-only in-process KYUUCON look-alike
    mock_authorize.html  dev-only authorize screen served by routes/kyuucon_mock.py
"""
