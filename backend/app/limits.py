"""Every request limit in one place.

At an event hundreds of people share one Wi-Fi address, so the per-address
limits are generous and only stop floods. The strict ones are per account.
Limits marked "failures" are given back when the attempt succeeds.
"""

from __future__ import annotations

from .rate_limit import RateLimit

MINUTE = 60
HOUR = 60 * MINUTE

# Sign-in (failures)
LOGIN_ACCOUNT_FROM_ADDRESS = RateLimit("login-pair", 10, 5 * MINUTE)
LOGIN_ACCOUNT = RateLimit("login-account", 50, 30 * MINUTE)
LOGIN_ADDRESS = RateLimit("login-address", 300, 5 * MINUTE)
CHANGE_PASSWORD = RateLimit("change-password", 8, 10 * MINUTE)

# Account creation and single sign-on (every request)
REGISTER_ADDRESS = RateLimit("register-address", 120, 10 * MINUTE)
SSO_START_ADDRESS = RateLimit("sso-start-address", 300, 5 * MINUTE)

# Verification codes by email (every request that would send one). The mailbox
# behind them has a daily quota of its own, about 500 emails for free Gmail.
OTP_COOLDOWN = RateLimit("email-otp-cooldown", 1, MINUTE)
OTP_SEND_EMAIL = RateLimit("email-otp-send", 5, 15 * MINUTE)
OTP_SEND_EMAIL_DAILY = RateLimit("email-otp-send-day", 20, 24 * HOUR)
OTP_SEND_ADDRESS = RateLimit("email-otp-address", 60, 15 * MINUTE)
# Wrong codes (failures). Each code also dies on its 5th wrong guess.
OTP_VERIFY_ADDRESS = RateLimit("email-otp-verify", 200, 15 * MINUTE)

# Void PIN (failures). The PIN is short, so a slow guesser is stopped as well.
VOID_PIN = RateLimit("void-pin", 5, MINUTE)
VOID_PIN_HOURLY = RateLimit("void-pin-hour", 20, HOUR)

# Unlocking Cashier Mode (failures), on top of the 60 second cooldown after 5
# wrong PINs: 4 digits would not outlast a patient guesser. The account
# password keeps working when the PIN limit is used up.
CASHIER_PIN_HOURLY = RateLimit("cashier-pin-hour", 20, HOUR)
CASHIER_PASSWORD = RateLimit("cashier-password", 8, 10 * MINUTE)

# Event Ticket Codes and external tickets (failures)
TICKET_CODE_USER = RateLimit("ticket-code-user", 10, 10 * MINUTE)
TICKET_CODE_ADDRESS = RateLimit("ticket-code-address", 200, 10 * MINUTE)
# Requests that may ask the ticket provider, per account (every request).
# Behind them is somebody else's quota: KYUUCON locks a client that floods it.
CHECK_IN_USER = RateLimit("check-in", 30, 10 * MINUTE)
CLAIM_USER = RateLimit("claim", 30, 5 * MINUTE)
PASS_LOOKUP = RateLimit("pass-lookup", 120, MINUTE)
# Visitor pass lookups that find nobody (failures).
PASS_LOOKUP_MISS = RateLimit("pass-lookup-miss", 30, 5 * MINUTE)
# The POS visitor search by name (every request; the app waits for a pause in typing).
VISITOR_SEARCH = RateLimit("visitor-search", 120, MINUTE)

# Fanmeet pages (every request). The public one reloads itself every 30 seconds
# on every phone around the booth, so its limit only stops floods.
FANMEET_ADDRESS = RateLimit("fanmeet-address", 3_000, MINUTE)
FANMEET_STANDING = RateLimit("fanmeet-standing", 120, MINUTE)

# Meetups (every request)
MEETUP_POST = RateLimit("meetup-post", 10, 10 * MINUTE)
MEETUP_INTEREST = RateLimit("meetup-interest", 60, MINUTE)
