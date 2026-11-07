"""The get_account_balance tool: read the user's coins through the saas service.

Only the saas service knows the balance (the quota enquiry), so this module
asks it and never reads another service's data. The saas client is passed in,
so tests use a fake one and the real one is chosen where the worker starts.
"""

from dataclasses import dataclass
from decimal import ROUND_HALF_UP, Decimal, InvalidOperation
from typing import Protocol

import httpx

COIN_ASSET = "coin"


class QuotaSource(Protocol):
    """Anything that can answer the saas quota enquiry."""

    async def get_quota(
        self, asset: str, user_id: str, workspace_id: str | None = None
    ) -> dict: ...


class SaasQuotaClient:
    """The real source: GET /enrollments/quotas on the saas service."""

    def __init__(self, base_url: str, api_key: str, timeout: float = 10.0):
        self._base_url = base_url
        self._api_key = api_key
        self._timeout = timeout

    async def get_quota(
        self, asset: str, user_id: str, workspace_id: str | None = None
    ) -> dict:
        params = {"asset": asset, "user_id": user_id}
        if workspace_id:
            params["workspace_id"] = workspace_id
        async with httpx.AsyncClient(
            base_url=self._base_url,
            headers={"x-api-key": self._api_key},
            timeout=self._timeout,
        ) as client:
            response = await client.get("/enrollments/quotas", params=params)
            response.raise_for_status()
            return response.json()


@dataclass
class Balance:
    available: str  # coins the user can use now
    debt: str  # coins owed ("0" when none)
    headroom: str  # credit still open (equals available for prepaid users)
    unit: str


def read_balance(quota: dict) -> Balance:
    """Turn the saas answer into a Balance.

    Prepaid users have `available`; postpaid users have `leftover`,
    `remaining_headroom` and `outstanding_debt` (same rules as the bot's
    balance screen).
    """
    postpaid = (quota.get("billing_mode") or "prepaid") == "postpaid"
    if postpaid:
        available = quota.get("leftover", 0)
        headroom = quota.get("remaining_headroom", quota.get("available", 0))
    else:
        available = quota.get("available", quota.get("quota", 0))
        headroom = available
    return Balance(
        available=_coins(available),
        debt=_coins(quota.get("outstanding_debt", 0)),
        headroom=_coins(headroom),
        unit=quota.get("unit") or COIN_ASSET,
    )


def _coins(value: object) -> str:
    """At most two decimals, no trailing zeros: 12.50 -> "12.5"."""
    try:
        amount = Decimal(str(value)).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)
    except (InvalidOperation, ValueError):
        return str(value)
    return format(amount, "f").rstrip("0").rstrip(".") or "0"


async def get_account_balance(
    source: QuotaSource, user_id: str, workspace_id: str | None = None
) -> dict:
    """The tool body. The result goes back to the model as the tool answer.

    When the saas service cannot be reached the answer says so plainly, so
    the model tells the user to retry instead of inventing a number.
    """
    try:
        quota = await source.get_quota(COIN_ASSET, user_id, workspace_id)
    except Exception:  # noqa: BLE001 - any failure means "balance unavailable"
        return {"ok": False, "error": "balance_unavailable"}
    balance = read_balance(quota)
    return {
        "ok": True,
        "available": balance.available,
        "debt": balance.debt,
        "has_debt": Decimal(balance.debt) > 0,
        "credit_left": balance.headroom,
        "unit": balance.unit,
    }
