"""Test rig: a real Temporal dev server, a real MongoDB, and a fake ai-toolkit.

The fake ai-toolkit is a real HTTP server that answers the same routes as the
production ai-toolkit transcribe API. It counts every task creation, because a
creation is what gets billed. Tests use it to prove "no duplicate billing".
"""

import asyncio
import json
import re
import threading
import time
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from dataclasses import dataclass
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from temporalio.client import Client
from temporalio.testing import WorkflowEnvironment
from temporalio.worker import Worker

from mirza_core.activities.transcribe import TranscribeActivities
from mirza_core.case.models import Case
from mirza_core.intake.accept import InboundVoice, accept
from mirza_core.store import connect
from mirza_core.toolkit.client import AiToolkitClient
from mirza_core.workflows.request import RequestWorkflow
from mirza_core.workflows.start import TemporalStarter

TASK_QUEUE = "core-test"
TOOLKIT_KEY = "fake-toolkit-key"  # a test value, not a real key
ROUTE = "/api/ai/v1/transcribes"


class FakeToolkit:
    """Answers like ai-toolkit. Tasks finish after `polls_before_done` status checks."""

    def __init__(
        self,
        polls_before_done: int = 2,
        text: str = "سلام",
        error_code=None,
        status_fail_polls: int = 0,
        submit_mode: str = "ok",
        status_override: str | None = None,
        honours_key: bool = True,
    ):
        self.polls_before_done = polls_before_done
        self.text = text
        self.error_code = error_code
        # The first N status checks answer 503 (an ai-toolkit outage).
        self.status_fail_polls = status_fail_polls
        self.failed_polls = 0
        # "ok", "accept_then_500" (task created, answer is 500), "reject_429_once",
        # "always_500" (like accept_then_500, and every resend's answer is lost too).
        self.submit_mode = submit_mode
        self._rejected_once = False
        # Answer this status instead of progressing (e.g. "paused").
        self.status_override = status_override
        self.submissions: list[dict] = []  # one entry per billed task creation
        self.replays = 0  # creates answered with an earlier task (same Idempotency-Key)
        # Like an ai-toolkit before feature/transcribe-idempotency: the key is ignored.
        self.honours_key = honours_key
        self._by_key: dict[str, str] = {}
        self.polls = 0  # status checks, all tasks
        self.bad_keys = 0  # requests with a wrong or missing key
        self._task_polls: dict[str, int] = {}
        self._lock = threading.Lock()
        fake = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):  # keep test output quiet
                return

            def _reply(self, code: int, body: bytes, content_type: str) -> None:
                self.send_response(code)
                self.send_header("content-type", content_type)
                self.send_header("content-length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def _authorized(self) -> bool:
                if self.headers.get("x-api-key") == TOOLKIT_KEY:
                    return True
                with fake._lock:
                    fake.bad_keys += 1
                self._reply(401, b'{"detail":"bad key"}', "application/json")
                return False

            def do_POST(self):
                if not self._authorized():
                    return
                if self.path != ROUTE:
                    return self._reply(404, b"{}", "application/json")
                body = json.loads(self.rfile.read(int(self.headers["content-length"])))
                if fake.submit_mode == "reject_429_once" and not fake._rejected_once:
                    fake._rejected_once = True
                    return self._reply(429, b'{"detail":"slow down"}', "application/json")
                key = self.headers.get("Idempotency-Key") if fake.honours_key else None
                with fake._lock:
                    earlier = fake._by_key.get(key) if key else None
                    if earlier is not None:
                        fake.replays += 1
                    else:
                        fake.submissions.append(body)
                        uid = f"task-{len(fake.submissions)}"
                        if key:
                            fake._by_key[key] = uid
                if earlier is not None and fake.submit_mode == "always_500":
                    return self._reply(500, b'{"detail":"boom"}', "application/json")
                if earlier is not None:
                    payload = {"uid": earlier, "task_status": "init", "idempotency_key": "h"}
                    return self._reply(200, json.dumps(payload).encode(), "application/json")
                if fake.submit_mode in {"accept_then_500", "always_500"}:
                    return self._reply(500, b'{"detail":"boom"}', "application/json")
                payload = {"uid": uid, "task_status": "init"}
                if key:
                    payload["idempotency_key"] = "h"
                self._reply(201, json.dumps(payload).encode(), "application/json")

            def do_GET(self):
                if not self._authorized():
                    return
                match = re.fullmatch(ROUTE + r"/([^/]+)(/result)?", self.path)
                if match is None:
                    return self._reply(404, b"{}", "application/json")
                uid, is_result = match.group(1), match.group(2)
                if is_result:
                    return self._reply(200, fake.text.encode(), "text/plain; charset=utf-8")
                with fake._lock:
                    fake.polls += 1
                    if fake.failed_polls < fake.status_fail_polls:
                        fake.failed_polls += 1
                        return self._reply(503, b'{"detail":"outage"}', "application/json")
                    fake._task_polls[uid] = fake._task_polls.get(uid, 0) + 1
                    count = fake._task_polls[uid]
                if fake.status_override:
                    state = {"task_status": fake.status_override}
                elif fake.error_code:
                    state = {"task_status": "error", "failure_code": fake.error_code}
                elif count > fake.polls_before_done:
                    state = {"task_status": "completed", "usage_id": f"usage-{uid}"}
                else:
                    state = {"task_status": "processing"}
                self._reply(200, json.dumps(state).encode(), "application/json")

        self._server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self._server.daemon_threads = True
        self.url = f"http://127.0.0.1:{self._server.server_address[1]}/api/ai/v1"
        self._thread = threading.Thread(target=self._server.serve_forever, daemon=True)
        self._thread.start()

    def close(self) -> None:
        self._server.shutdown()
        self._server.server_close()


@dataclass
class Rig:
    client: Client
    starter: TemporalStarter
    toolkit: FakeToolkit
    mongo_url: str
    db_name: str
    temporal_address: str

    async def submit_voice(self, message_id: str = "9", user_id: str = "user-1") -> Case:
        message = InboundVoice(
            channel="telegram",
            chat_id="111",
            message_id=message_id,
            user_id=user_id,
            kind="voice",
            file_url="https://media.example/a.ogg",
        )
        return await accept(message, self.starter)


@asynccontextmanager
async def core_rig(
    mongo_url: str,
    db_name: str,
    *,
    toolkit: FakeToolkit,
    heartbeat_seconds: int = 5,
    poll_seconds: float = 0.05,
    outage_budget_seconds: float = 900,
    unknown_budget_seconds: float = 1800,
    idempotent_submit: bool = False,
) -> AsyncIterator[Rig]:
    await connect(mongo_url, db_name)
    async with await WorkflowEnvironment.start_local() as env:
        client = env.client
        address = client.service_client.config.target_host
        starter = TemporalStarter(
            client, task_queue=TASK_QUEUE, heartbeat_seconds=heartbeat_seconds
        )
        activities = TranscribeActivities(
            AiToolkitClient(toolkit.url, TOOLKIT_KEY),
            model="mirza-stt",
            poll_seconds=poll_seconds,
            outage_budget_seconds=outage_budget_seconds,
            unknown_budget_seconds=unknown_budget_seconds,
            save_pause_seconds=0.05,
            idempotent_submit=idempotent_submit,
        )
        async with Worker(
            client,
            task_queue=TASK_QUEUE,
            workflows=[RequestWorkflow],
            activities=activities.all(),
        ):
            yield Rig(client, starter, toolkit, mongo_url, db_name, address)


async def wait_for_case(case_id, predicate, timeout: float = 30.0, interval: float = 0.05) -> Case:
    """Poll the stored case until predicate(case) is true. Fails with the last status."""
    from bson import ObjectId

    deadline = time.monotonic() + timeout
    while True:
        case = await Case.get(ObjectId(str(case_id)))
        if case is not None and predicate(case):
            return case
        if time.monotonic() > deadline:
            status = None if case is None else (case.status, case.failure_code)
            raise AssertionError(f"case {case_id} did not reach the state; last {status}")
        await asyncio.sleep(interval)


def is_final(case: Case) -> bool:
    return case.status in {"completed", "failed"}
