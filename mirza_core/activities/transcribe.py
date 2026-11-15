"""The transcribe step: submit once, wait for the result, save the text.

Rules this file keeps (the reviewer's findings A to C are in the reading guide):

- Submit is the only billed call. Every create of a case carries the same
  Idempotency-Key (toolkit.client.submit_key), and ai-toolkit answers a repeat
  with the first task, so a resend can never bill twice.
- With idempotent_submit on, a lost answer (timeout, 5xx, reset after the
  request was sent) or a task id that could not be saved is retried: the
  activity fails as retryable and the next attempt resends the same create.
  Resending stops after the outage budget (counted from the first lost answer,
  stored on the case), and happens only once an answer has shown this
  ai-toolkit stores the key (so not after a rollback, nor before the first
  answer after a worker restart). With it off, or past those limits, the case fails with
  "ارسال نامطمئن" and support gets a log line, as before.
- A refused request (429, connection never opened) is always safe to retry.
- Waiting for the result tolerates ai-toolkit outages by time, not by count.
  Each wait sends a heartbeat. The start of an outage and of an unknown status
  is stored on the case, so a restarted worker keeps counting from the same
  moment.
- Any status other than pending, completed or error (e.g. "paused") is capped.
"""

import asyncio
import logging
from datetime import datetime

import httpx
from bson import ObjectId
from temporalio import activity
from temporalio.exceptions import ApplicationError

from mirza_core.case.models import Case, utcnow
from mirza_core.case.outcome import mark_failed_if_unfinished
from mirza_core.library.save import save_transcript
from mirza_core.retry import retry_action
from mirza_core.toolkit.client import (
    PENDING_STATUSES,
    SubmitAmbiguous,
    ToolkitError,
    TranscriptionClient,
    submit_key,
)
from mirza_core.workflows.request import RECORD_FAILURE_ACTIVITY, TRANSCRIBE_ACTIVITY

log = logging.getLogger("mirza_core.transcribe")

# Shown to the user when a submit may have created a task that we cannot confirm.
AMBIGUOUS_SUBMIT_MESSAGE = "ارسال نامطمئن: ممکن است کار ساخته شده باشد؛ پشتیبانی بررسی می‌کند."


def _is_transient(error: Exception) -> bool:
    if isinstance(error, ToolkitError):
        return error.retryable
    return isinstance(error, httpx.HTTPError)


def _final(error: ToolkitError) -> ApplicationError:
    return ApplicationError(
        f"ai-toolkit refused the request ({error.status_code})",
        type="toolkit_rejected",
        non_retryable=True,
    )


def _resend(reason: str) -> ApplicationError:
    """Retryable: the next attempt resends the same create under the same key."""
    return ApplicationError(reason, type="submit_resend", non_retryable=False)


class TranscribeActivities:
    def __init__(
        self,
        toolkit: TranscriptionClient,
        model: str,
        poll_seconds: float,
        outage_budget_seconds: float = 900,
        unknown_budget_seconds: float = 1800,
        save_attempts: int = 6,
        save_pause_seconds: float = 0.5,
        idempotent_submit: bool = False,
    ):
        self.toolkit = toolkit
        self.model = model
        self.poll_seconds = poll_seconds
        self.outage_budget_seconds = outage_budget_seconds
        self.unknown_budget_seconds = unknown_budget_seconds
        self.save_attempts = save_attempts
        self.save_pause_seconds = save_pause_seconds
        self.idempotent_submit = idempotent_submit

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
            await self._submit_once(case)
        uid = case.provider_task_uid

        state = await self._wait_for_result(case, uid)
        body = await self._fetch_text(uid)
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
    async def record_failure(self, case_id: str, reason: str, message: str = "") -> None:
        await mark_failed_if_unfinished(case_id, reason, message)

    async def _submit_once(self, case: Case) -> None:
        case.begin_step("submit")
        try:
            uid = await self.toolkit.submit(
                file_url=case.file_url,
                user_id=case.user_id,
                case_id=str(case.id),
                model=self.model,
                idempotency_key=submit_key(str(case.id)),
            )
        except SubmitAmbiguous as error:
            if self._may_resend(case):
                case.finish_step("submit", "failed", reason="submit_ambiguous_resend")
                await case.save()
                log.warning(
                    "case %s: submit answer lost; resending the same create", case.case_code
                )
                raise _resend("submit answer lost") from error
            case.finish_step("submit", "failed", reason="submit_ambiguous")
            await case.save()
            log.error(
                "case %s: submit outcome unknown; support must check ai-toolkit", case.case_code
            )
            raise ApplicationError(
                AMBIGUOUS_SUBMIT_MESSAGE, type="submit_ambiguous", non_retryable=True
            ) from error
        except ToolkitError as error:
            if error.retryable:
                raise  # not accepted, so a retry is safe
            raise _final(error) from error

        case.provider_task_uid = uid
        case.finish_step("submit", model=self.model, task_uid=uid)
        try:
            await retry_action(
                case.save,
                attempts=self.save_attempts,
                pause_seconds=self.save_pause_seconds,
            )
        except Exception as error:  # noqa: BLE001 - the task exists; we only lost its id
            if self._may_resend(case):
                log.warning(
                    "case %s: task %s id not saved; the resend will name it again",
                    case.case_code,
                    uid,
                )
                raise _resend("task id not saved") from error
            log.error(
                "case %s: task %s was created but its id could not be saved; "
                "support must reconcile it",
                case.case_code,
                uid,
            )
            raise ApplicationError(
                AMBIGUOUS_SUBMIT_MESSAGE, type="submit_ambiguous", non_retryable=True
            ) from error
        log.info("case %s submitted task %s", case.case_code, uid)

    def _may_resend(self, case: Case) -> bool:
        """Say if a lost create may be sent again under the same key.

        Only with the setting on, once an answer from this ai-toolkit has shown
        that it stores the key (not just after a worker restart), and within the
        outage budget counted from the first lost answer (kept
        on the case, so a restarted worker counts from the same moment).
        """
        if not self.idempotent_submit or getattr(self.toolkit, "honours_key", None) is not True:
            return False
        step = case.begin_step("submit")
        since = step.detail.setdefault("resend_since", utcnow().isoformat())
        spent = (utcnow() - datetime.fromisoformat(since)).total_seconds()
        return spent <= self.outage_budget_seconds

    async def _wait_for_result(self, case: Case, uid: str):
        case.begin_step("transcribe")
        await case.save()
        while True:
            activity.heartbeat(uid)
            try:
                state = await self.toolkit.status(uid)
            except (ToolkitError, httpx.HTTPError) as error:
                if not _is_transient(error):
                    raise _final(error) from error
                await self._wait_or_give_up(
                    case, "outage_since", self.outage_budget_seconds, "toolkit_unreachable"
                )
                continue
            await self._clear_mark(case, "outage_since")

            if state.done:
                await self._clear_mark(case, "unknown_since")
                return state
            if state.failed:
                case.finish_step("transcribe", "failed", failure_code=state.failure_code)
                await case.save()
                raise ApplicationError(
                    f"task {uid} failed",
                    type=state.failure_code or "toolkit_failed",
                    non_retryable=True,
                )
            if state.status in PENDING_STATUSES:
                await self._clear_mark(case, "unknown_since")
                await asyncio.sleep(self.poll_seconds)
                continue
            await self._wait_or_give_up(
                case, "unknown_since", self.unknown_budget_seconds, "toolkit_stalled"
            )

    async def _fetch_text(self, uid: str) -> str:
        try:
            return await self.toolkit.result(uid)
        except ToolkitError as error:
            if error.retryable:
                raise
            raise _final(error) from error

    async def _wait_or_give_up(self, case: Case, key: str, budget: float, code: str) -> None:
        """Sleep one poll interval, or fail once the budget counted from `key` is spent."""
        step = case.begin_step("transcribe")
        now = utcnow()
        since = step.detail.get(key)
        if since is None:
            step.detail[key] = now.isoformat()
            await case.save()
            started = now
        else:
            started = datetime.fromisoformat(since)
        if (now - started).total_seconds() > budget:
            case.finish_step("transcribe", "failed", failure_code=code)
            await case.save()
            raise ApplicationError(
                f"{code}: no answer within the budget", type=code, non_retryable=True
            )
        await asyncio.sleep(self.poll_seconds)

    async def _clear_mark(self, case: Case, key: str) -> None:
        step = case.find_step("transcribe")
        if step is not None and key in step.detail:
            del step.detail[key]
            await case.save()


async def _load(case_id: str) -> Case:
    case = await Case.get(ObjectId(case_id))
    if case is None:
        raise ApplicationError("case not found", type="case_missing", non_retryable=True)
    return case
