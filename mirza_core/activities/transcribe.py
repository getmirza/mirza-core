"""The transcribe step: submit once, then wait for the result.

Durability rules this file keeps:
- The ai-toolkit task id is stored on the case before anything waits on it. If
  the worker dies while polling, the retry finds the id and polls again; it
  does not submit a second (billed) task.
- A rejected file is not retried, so it is not billed twice either.
- Each status check sends a heartbeat, so Temporal sees a live worker.

Known gap (recorded in the reading guide): if the worker dies after ai-toolkit
accepted the submission but before the id was saved, the retry submits again.
Closing that window needs an idempotency key on ai-toolkit's create route.
"""

import asyncio
import logging

from bson import ObjectId
from temporalio import activity
from temporalio.exceptions import ApplicationError

from mirza_core.case.models import FINAL_STATUSES, Case
from mirza_core.library.save import save_transcript
from mirza_core.toolkit.client import ToolkitError, TranscriptionClient
from mirza_core.workflows.request import RECORD_FAILURE_ACTIVITY, TRANSCRIBE_ACTIVITY

log = logging.getLogger("mirza_core.transcribe")


async def _call(awaitable):
    """Run one ai-toolkit call. A client error is final; a server error is retried."""
    try:
        return await awaitable
    except ToolkitError as error:
        if error.retryable:
            raise
        raise ApplicationError(
            f"ai-toolkit answered HTTP {error.status_code}",
            type="toolkit_rejected",
            non_retryable=True,
        ) from error


class TranscribeActivities:
    def __init__(self, toolkit: TranscriptionClient, model: str, poll_seconds: float):
        self.toolkit = toolkit
        self.model = model
        self.poll_seconds = poll_seconds

    def all(self) -> list:
        return [self.transcribe_case, self.record_failure]

    @activity.defn(name=TRANSCRIBE_ACTIVITY)
    async def transcribe_case(self, case_id: str) -> str:
        case = await _load(case_id)
        if case.status == "completed":
            return case.text_id
        if case.status == "failed":
            raise ApplicationError("case already failed", type="case_failed", non_retryable=True)

        case.status = "transcribing"
        if case.provider_task_uid is None:
            case.begin_step("submit")
            uid = await _call(
                self.toolkit.submit(
                    file_url=case.file_url,
                    user_id=case.user_id,
                    case_id=case_id,
                    model=self.model,
                )
            )
            case.provider_task_uid = uid
            case.finish_step("submit", model=self.model, task_uid=uid)
            await case.save()
            log.info("case %s submitted task %s", case.case_code, uid)
        uid = case.provider_task_uid

        case.begin_step("transcribe")
        await case.save()
        while True:
            activity.heartbeat(uid)
            state = await _call(self.toolkit.status(uid))
            if state.done:
                break
            if state.failed:
                case.finish_step("transcribe", "failed", failure_code=state.failure_code)
                await case.save()
                raise ApplicationError(
                    f"task {uid} failed",
                    type=state.failure_code or "toolkit_failed",
                    non_retryable=True,
                )
            await asyncio.sleep(self.poll_seconds)

        body = await _call(self.toolkit.result(uid))
        text = await save_transcript(
            owner_id=case.user_id,
            case_id=case_id,
            kind=case.kind,
            file_url=case.file_url,
            body=body,
        )
        case.text_id = str(text.id)
        case.status = "completed"
        case.finish_step("transcribe", usage_id=state.usage_id)
        await case.save()
        log.info("case %s completed", case.case_code)
        return str(text.id)

    @activity.defn(name=RECORD_FAILURE_ACTIVITY)
    async def record_failure(self, case_id: str, reason: str) -> None:
        case = await _load(case_id)
        if case.status in FINAL_STATUSES:
            return  # a finished case (result or first failure) is never overwritten
        case.status = "failed"
        case.failure_code = reason
        for step in case.steps:
            if step.status == "running":
                step.status = "failed"
        await case.save()
        log.info("case %s failed: %s", case.case_code, reason)


async def _load(case_id: str) -> Case:
    case = await Case.get(ObjectId(case_id))
    if case is None:
        raise ApplicationError("case not found", type="case_missing", non_retryable=True)
    return case
