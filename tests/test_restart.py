"""Restart test: the worker process is killed in the middle of a job, then started again.

What is real here: the worker is a separate OS process (python -m mirza_core.worker),
killed with SIGKILL (no clean shutdown), and a second one is started. The Temporal
dev server, MongoDB and the HTTP server for ai-toolkit are real too; they run in the
test process and are not restarted.

What is not: the Temporal server, MongoDB and ai-toolkit are not killed. The
crash of a dependency is not covered here (see the reading guide).
"""

import asyncio
import os
import signal
import subprocess
import sys
import time

from bson import ObjectId
from harness import TASK_QUEUE, TOOLKIT_KEY, FakeToolkit, is_final, wait_for_case
from temporalio.testing import WorkflowEnvironment

from mirza_core.case.view import what_happened
from mirza_core.intake.accept import InboundVoice, accept, resume_unfinished
from mirza_core.library.models import Source, Text
from mirza_core.store import connect
from mirza_core.workflows.start import TemporalStarter

REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


class _StarterThatStopsEarly:
    """Stores the case and then 'crashes' before the workflow starts."""

    async def start(self, case_id: str) -> None:
        return None


def _spawn_worker(log_path, mongo_url, db_name, address, toolkit_url):
    env = dict(os.environ)
    env.update(
        {
            "MIRZA_CORE_MONGO_URL": mongo_url,
            "MIRZA_CORE_MONGO_DB": db_name,
            "MIRZA_CORE_TEMPORAL_ADDRESS": address,
            "MIRZA_CORE_TASK_QUEUE": TASK_QUEUE,
            "MIRZA_CORE_TOOLKIT_URL": toolkit_url,
            "MIRZA_CORE_TOOLKIT_API_KEY": TOOLKIT_KEY,
            "MIRZA_CORE_POLL_SECONDS": "0.2",
            "MIRZA_CORE_HEARTBEAT_SECONDS": "3",
        }
    )
    log = open(log_path, "w", encoding="utf-8")
    return subprocess.Popen(
        [sys.executable, "-m", "mirza_core.worker"],
        cwd=REPO_ROOT,
        env=env,
        stdout=log,
        stderr=subprocess.STDOUT,
    )


async def _wait_true(check, timeout: float, what: str) -> None:
    deadline = time.monotonic() + timeout
    while not check():
        if time.monotonic() > deadline:
            raise AssertionError(f"timed out waiting for {what}")
        await asyncio.sleep(0.05)


def _message(message_id: str) -> InboundVoice:
    return InboundVoice(
        channel="telegram",
        chat_id="111",
        message_id=message_id,
        user_id="user-1",
        kind="voice",
        file_url="https://media.example/long.ogg",
    )


def test_worker_killed_mid_job_resumes_and_bills_once(mongo_url, db_name, tmp_path):
    async def scenario():
        await connect(mongo_url, db_name)
        toolkit = FakeToolkit(polls_before_done=40, text="متن کامل جلسه")
        worker = None
        try:
            async with await WorkflowEnvironment.start_local() as env:
                address = env.client.service_client.config.target_host
                starter = TemporalStarter(env.client, TASK_QUEUE, heartbeat_seconds=3)
                worker_args = (mongo_url, db_name, address, toolkit.url)

                worker = _spawn_worker(tmp_path / "worker-a.log", *worker_args)
                case = await accept(_message("100"), starter)
                mid_job = await wait_for_case(
                    case.id,
                    lambda c: c.status == "transcribing" and c.provider_task_uid is not None,
                )
                await _wait_true(lambda: toolkit.polls >= 3, 60, "three status checks")

                # Hard stop: no cleanup, like a crashed or OOM-killed process.
                worker.send_signal(signal.SIGKILL)
                worker.wait(timeout=30)
                polls_at_kill = toolkit.polls
                assert mid_job.provider_task_uid is not None

                worker = _spawn_worker(tmp_path / "worker-b.log", *worker_args)
                done = await wait_for_case(case.id, is_final, timeout=120)

                assert done.status == "completed", done.failure_code
                # Exactly one billed task, even though the worker died mid-job.
                assert len(toolkit.submissions) == 1
                # The new worker polled the same task the old one had started.
                assert toolkit.polls > polls_at_kill
                assert done.provider_task_uid == mid_job.provider_task_uid

                text = await Text.get(ObjectId(done.text_id))
                assert text.body == "متن کامل جلسه"
                assert await Text.count() == 1
                assert await Source.count() == 1

                report = await what_happened("user-1")
                assert report.status == "completed"
                assert [s["name"] for s in report.steps] == ["received", "submit", "transcribe"]
                assert all(s["status"] == "done" for s in report.steps)
        finally:
            if worker is not None and worker.poll() is None:
                worker.kill()
                worker.wait(timeout=30)
            toolkit.close()

    asyncio.run(scenario())


def test_case_stored_before_core_stopped_is_started_by_the_worker(mongo_url, db_name, tmp_path):
    async def scenario():
        await connect(mongo_url, db_name)
        toolkit = FakeToolkit(polls_before_done=1)
        worker = None
        try:
            async with await WorkflowEnvironment.start_local() as env:
                address = env.client.service_client.config.target_host
                # The core stored the case, then stopped before starting the workflow.
                case = await accept(_message("200"), _StarterThatStopsEarly())
                assert case.status == "received"

                worker = _spawn_worker(
                    tmp_path / "worker.log", mongo_url, db_name, address, toolkit.url
                )
                done = await wait_for_case(case.id, is_final, timeout=120)
                assert done.status == "completed", done.failure_code
                assert len(toolkit.submissions) == 1
                # Startup found the case and started it once; nothing else started it.
                assert await resume_unfinished(_StarterThatStopsEarly()) == 0
        finally:
            if worker is not None and worker.poll() is None:
                worker.kill()
                worker.wait(timeout=30)
            toolkit.close()

    asyncio.run(scenario())
