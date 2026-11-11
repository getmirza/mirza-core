"""Start the work of a case. The workflow id is the case id, so starting twice is safe.

If the workflow exists but is no longer running (it was terminated, or it ended
without finishing the case), the case is marked failed with a reason. An
unfinished case is never left silently in progress.
"""

import logging

from temporalio.client import Client, WorkflowExecutionStatus
from temporalio.common import WorkflowIDReusePolicy
from temporalio.exceptions import WorkflowAlreadyStartedError

from mirza_core.case.outcome import mark_failed_if_unfinished
from mirza_core.workflows.request import RequestInput, RequestWorkflow

log = logging.getLogger("mirza_core.start")


class TemporalStarter:
    def __init__(
        self,
        client: Client,
        task_queue: str,
        heartbeat_seconds: int = 60,
        start_to_close_seconds: int = 7200,
        budget_seconds: int = 86400,
    ):
        self._client = client
        self._task_queue = task_queue
        self._options = {
            "heartbeat_seconds": heartbeat_seconds,
            "start_to_close_seconds": start_to_close_seconds,
            "budget_seconds": budget_seconds,
        }

    async def start(self, case_id: str) -> None:
        try:
            await self._client.start_workflow(
                RequestWorkflow.run,
                RequestInput(case_id=case_id, **self._options),
                id=f"case:{case_id}",
                task_queue=self._task_queue,
                # Never run the same case twice, even after it finished.
                id_reuse_policy=WorkflowIDReusePolicy.REJECT_DUPLICATE,
            )
        except WorkflowAlreadyStartedError:
            await self._check_still_running(case_id)

    async def _check_still_running(self, case_id: str) -> None:
        description = await self._client.get_workflow_handle(f"case:{case_id}").describe()
        if description.status == WorkflowExecutionStatus.RUNNING:
            return
        status = description.status.name if description.status else "UNKNOWN"
        log.error("case %s: workflow is %s but the case is unfinished", case_id, status)
        await mark_failed_if_unfinished(
            case_id, "workflow_closed", f"workflow ended without a result ({status})"
        )
