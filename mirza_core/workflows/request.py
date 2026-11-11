"""RequestWorkflow: one request, from the first step to the final state.

Workflow code must be deterministic: it does no I/O and reads no clock. All
outside work happens in activities (see mirza_core/activities).
"""

from dataclasses import dataclass
from datetime import timedelta

from temporalio import workflow
from temporalio.common import RetryPolicy
from temporalio.exceptions import ActivityError, ApplicationError
from temporalio.exceptions import TimeoutError as TemporalTimeoutError

TRANSCRIBE_ACTIVITY = "transcribe_case"
RECORD_FAILURE_ACTIVITY = "record_failure"


@dataclass
class RequestInput:
    case_id: str
    heartbeat_seconds: int = 60
    start_to_close_seconds: int = 7200
    # All attempts together may last this long; after that the case fails by name.
    budget_seconds: int = 86400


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
                schedule_to_close_timeout=timedelta(seconds=request.budget_seconds),
                # No attempt limit: a dependency that is down only delays the job.
                # Named final errors (non-retryable) end it earlier.
                retry_policy=RetryPolicy(
                    initial_interval=timedelta(seconds=1),
                    backoff_coefficient=2.0,
                    maximum_interval=timedelta(seconds=60),
                ),
            )
            return RequestResult(status="completed", text_id=text_id)
        except ActivityError as error:
            reason, message = _reason(error)
            # Recording the failure also retries without a count limit, within six hours.
            await workflow.execute_activity(
                RECORD_FAILURE_ACTIVITY,
                args=[request.case_id, reason, message],
                start_to_close_timeout=timedelta(seconds=60),
                schedule_to_close_timeout=timedelta(hours=6),
                retry_policy=RetryPolicy(
                    initial_interval=timedelta(seconds=1),
                    backoff_coefficient=2.0,
                    maximum_interval=timedelta(seconds=60),
                ),
            )
            return RequestResult(status="failed", failure_code=reason)


def _reason(error: ActivityError) -> tuple[str, str]:
    """(machine reason, sentence for the user) from the activity failure."""
    cause = error.cause
    if isinstance(cause, ApplicationError) and cause.type:
        return cause.type, str(cause.message)
    if isinstance(cause, TemporalTimeoutError):
        return "transcribe_timeout", ""
    return "transcribe_failed", ""
