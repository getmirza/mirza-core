"""RequestWorkflow: one request, from the first step to the final state.

Workflow code must be deterministic: it does no I/O and reads no clock. All
outside work happens in activities (see mirza_core/activities).
"""

from dataclasses import dataclass
from datetime import timedelta

from temporalio import workflow
from temporalio.common import RetryPolicy
from temporalio.exceptions import ActivityError, ApplicationError

TRANSCRIBE_ACTIVITY = "transcribe_case"
RECORD_FAILURE_ACTIVITY = "record_failure"


@dataclass
class RequestInput:
    case_id: str
    heartbeat_seconds: int = 60
    start_to_close_seconds: int = 7200
    max_attempts: int = 5


@dataclass
class RequestResult:
    status: str  # completed | failed
    text_id: str | None = None
    failure_code: str | None = None


@workflow.defn(name="RequestWorkflow")
class RequestWorkflow:
    @workflow.run
    async def run(self, request: RequestInput) -> RequestResult:
        try:
            text_id = await workflow.execute_activity(
                TRANSCRIBE_ACTIVITY,
                request.case_id,
                start_to_close_timeout=timedelta(seconds=request.start_to_close_seconds),
                heartbeat_timeout=timedelta(seconds=request.heartbeat_seconds),
                retry_policy=RetryPolicy(
                    initial_interval=timedelta(seconds=1),
                    backoff_coefficient=2.0,
                    maximum_interval=timedelta(seconds=30),
                    maximum_attempts=request.max_attempts,
                ),
            )
            return RequestResult(status="completed", text_id=text_id)
        except ActivityError as error:
            reason = _reason(error)
            await workflow.execute_activity(
                RECORD_FAILURE_ACTIVITY,
                args=[request.case_id, reason],
                start_to_close_timeout=timedelta(seconds=30),
                retry_policy=RetryPolicy(maximum_attempts=10),
            )
            return RequestResult(status="failed", failure_code=reason)


def _reason(error: ActivityError) -> str:
    cause = error.cause
    if isinstance(cause, ApplicationError) and cause.type:
        return cause.type
    return "transcribe_failed"
