"""Mark a case failed, without ever overwriting a finished case."""

import logging

from bson import ObjectId

from mirza_core.case.models import FINAL_STATUSES, Case

log = logging.getLogger("mirza_core.case")


async def mark_failed_if_unfinished(case_id: str, reason: str, message: str = "") -> bool:
    case = await Case.get(ObjectId(case_id))
    if case is None or case.status in FINAL_STATUSES:
        return False
    case.status = "failed"
    case.failure_code = reason
    case.failure_message = message or None
    for step in case.steps:
        if step.status == "running":
            step.status = "failed"
    await case.save()
    log.error("case %s failed: %s", case.case_code, reason)
    return True
