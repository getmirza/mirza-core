"""The core worker: runs the workflows and activities, and resumes unfinished cases.

Run with: python -m mirza_core.worker   (settings come from MIRZA_CORE_* variables)
"""

import asyncio
import logging

from temporalio.client import Client
from temporalio.worker import Worker

from mirza_core.activities.transcribe import TranscribeActivities
from mirza_core.intake.accept import resume_unfinished
from mirza_core.settings import Settings
from mirza_core.store import connect
from mirza_core.toolkit.client import AiToolkitClient
from mirza_core.workflows.request import RequestWorkflow
from mirza_core.workflows.start import TemporalStarter

log = logging.getLogger("mirza_core.worker")


async def run_worker(settings: Settings) -> None:
    await connect(settings.mongo_url, settings.mongo_db)
    client = await Client.connect(settings.temporal_address, namespace=settings.temporal_namespace)
    starter = TemporalStarter(
        client,
        task_queue=settings.task_queue,
        heartbeat_seconds=settings.heartbeat_seconds,
        start_to_close_seconds=settings.start_to_close_seconds,
    )
    resumed = await resume_unfinished(starter)
    log.info("resumed %d unfinished case(s)", resumed)
    activities = TranscribeActivities(
        AiToolkitClient(settings.toolkit_base_url, settings.toolkit_api_key),
        model=settings.transcribe_model,
        poll_seconds=settings.poll_seconds,
        outage_budget_seconds=settings.outage_budget_seconds,
        unknown_budget_seconds=settings.unknown_budget_seconds,
        idempotent_submit=settings.idempotent_submit,
    )
    worker = Worker(
        client,
        task_queue=settings.task_queue,
        workflows=[RequestWorkflow],
        activities=activities.all(),
    )
    log.info("worker running on queue %s", settings.task_queue)
    await worker.run()


def main() -> None:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(name)s %(message)s")
    asyncio.run(run_worker(Settings.from_env()))


if __name__ == "__main__":
    main()
