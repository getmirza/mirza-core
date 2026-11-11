"""Start the work of a case. The workflow id is the case id, so starting twice is safe."""

from temporalio.client import Client
from temporalio.common import WorkflowIDReusePolicy
from temporalio.exceptions import WorkflowAlreadyStartedError

from mirza_core.workflows.request import RequestInput, RequestWorkflow


class TemporalStarter:
    def __init__(
        self,
        client: Client,
        task_queue: str,
        heartbeat_seconds: int = 60,
        start_to_close_seconds: int = 7200,
        max_attempts: int = 5,
    ):
        self._client = client
        self._task_queue = task_queue
        self._options = {
            "heartbeat_seconds": heartbeat_seconds,
            "start_to_close_seconds": start_to_close_seconds,
            "max_attempts": max_attempts,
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
            pass
