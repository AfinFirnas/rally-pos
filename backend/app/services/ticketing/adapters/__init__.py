"""Ticketing provider adapters."""

from __future__ import annotations

from ....config import is_development
from ..models import TicketingConfig, TicketingConfigError
from ..ssrf import Resolver
from .base import TicketingAdapter
from .custom_rest import CustomAdapterSpec, CustomRestAdapter, parse_custom_adapter_config
from .kyuucon import KyuuconAdapter, compute_signature, preflight_ticket_code
from .mock import MOCK_ACCEPTED_EVENT_IDS, MOCK_TICKETS, MockTicketingAdapter


MOCK_NOT_ALLOWED_MESSAGE = "The mock ticket provider accepts published test codes and only works in development."


def build_adapter(config: TicketingConfig, *, resolver: Resolver | None = None) -> TicketingAdapter:
    if config.provider_type == "mock":
        if not is_development():
            raise TicketingConfigError(MOCK_NOT_ALLOWED_MESSAGE)
        return MockTicketingAdapter(config)
    if config.provider_type == "custom_rest":
        return CustomRestAdapter(config, resolver=resolver)
    return KyuuconAdapter(config, resolver=resolver)


__all__ = [
    "CustomAdapterSpec",
    "CustomRestAdapter",
    "KyuuconAdapter",
    "MOCK_ACCEPTED_EVENT_IDS",
    "MOCK_NOT_ALLOWED_MESSAGE",
    "MOCK_TICKETS",
    "MockTicketingAdapter",
    "TicketingAdapter",
    "build_adapter",
    "compute_signature",
    "parse_custom_adapter_config",
    "preflight_ticket_code",
]
