"""Retry one small durable write (for example, saving a task id) in place.

Used where a retry must not repeat a billed call: only the save is retried,
never the call that produced the value.
"""

import asyncio
from collections.abc import Awaitable, Callable


async def retry_action[T](
    action: Callable[[], Awaitable[T]],
    *,
    attempts: int = 6,
    pause_seconds: float = 0.5,
) -> T:
    """Call action until it works; pause doubles each time. Re-raises the last error."""
    for attempt in range(1, attempts + 1):
        try:
            return await action()
        except Exception:  # noqa: BLE001 - any failure is retried, then re-raised
            if attempt == attempts:
                raise
            await asyncio.sleep(pause_seconds * 2 ** (attempt - 1))
    raise AssertionError("unreachable")
