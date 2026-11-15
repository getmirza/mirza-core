"""The one boundary between the core and ai-toolkit.

Everything that calls a model goes through ai-toolkit, and the core only says
who pays (the user the job is for). Tests use a fake that implements the same
Protocol; the real client below is what production uses.

Routes used (ai-toolkit, see apps/transcribe/README.md):
  POST {base}/transcribes               create a task (this is what is billed);
                                        with an Idempotency-Key header a repeat of
                                        the same create returns the first task
  GET  {base}/transcribes/{uid}         task status
  GET  {base}/transcribes/{uid}/result  the text, when completed
"""

import logging
from dataclasses import dataclass
from typing import Protocol

import httpx

log = logging.getLogger("mirza_core.toolkit")

IDEMPOTENCY_HEADER = "Idempotency-Key"


def submit_key(case_id: str) -> str:
    """One key per case: every resend of this case's create names the same task."""
    return f"mirza-core:{case_id}:transcribe"


# "done" is not final: the result route only answers with the text for "completed".
DONE_STATUSES = {"completed"}
FAILED_STATUSES = {"error"}
# Statuses that mean "still working". Any other status (e.g. "paused") is not
# trusted to finish, so the activity caps how long it waits for it.
PENDING_STATUSES = {"draft", "init", "processing"}


@dataclass(frozen=True)
class TaskState:
    status: str
    failure_code: str | None = None
    usage_id: str | None = None

    @property
    def done(self) -> bool:
        return self.status in DONE_STATUSES

    @property
    def failed(self) -> bool:
        return self.status in FAILED_STATUSES


class ToolkitError(Exception):
    """ai-toolkit could not take the request. The message never carries the key.

    retryable=True means the request was not accepted, so a retry cannot bill twice.
    """

    def __init__(self, status_code: int | None, retryable: bool):
        detail = f"HTTP {status_code}" if status_code else "not reached"
        super().__init__(f"ai-toolkit: {detail}")
        self.status_code = status_code
        self.retryable = retryable


class SubmitAmbiguous(Exception):
    """A create request was sent and the answer is missing or an error (timeout, 5xx,
    reset connection). ai-toolkit may have created the task, so a retry could bill twice.
    """


class TranscriptionClient(Protocol):
    async def submit(
        self, *, file_url: str, user_id: str, case_id: str, model: str, idempotency_key: str
    ) -> str: ...

    async def status(self, task_uid: str) -> TaskState: ...

    async def result(self, task_uid: str) -> str: ...


class AiToolkitClient:
    def __init__(
        self,
        base_url: str,
        api_key: str,
        timeout: float = 30.0,
        transport: httpx.AsyncBaseTransport | None = None,
    ):
        self._base_url = base_url.rstrip("/")
        self._api_key = api_key
        self._timeout = timeout
        self._transport = transport
        # Learned from each create's answer: None until the first one. False means
        # this ai-toolkit ignores the key (e.g. after a rollback), so a resend
        # could bill twice and must not happen.
        self.honours_key: bool | None = None

    def _http(self) -> httpx.AsyncClient:
        return httpx.AsyncClient(
            headers={"x-api-key": self._api_key},
            timeout=self._timeout,
            transport=self._transport,
        )

    async def submit(
        self, *, file_url: str, user_id: str, case_id: str, model: str, idempotency_key: str
    ) -> str:
        body = {
            "file_url": file_url,
            "model": model,
            "user_id": user_id,  # the key acts on behalf of this user, so they pay
            "meta_data": {"case_id": case_id},
        }
        async with self._http() as http:
            try:
                response = await http.post(
                    f"{self._base_url}/transcribes",
                    json=body,
                    headers={IDEMPOTENCY_HEADER: idempotency_key},
                )
            except (httpx.ConnectError, httpx.ConnectTimeout) as error:
                # The connection never opened, so nothing was sent.
                raise ToolkitError(None, retryable=True) from error
            except httpx.HTTPError as error:
                raise SubmitAmbiguous() from error
        if response.status_code >= 500:
            raise SubmitAmbiguous()
        _raise_for_status(response)
        data = response.json()
        self.honours_key = bool(data.get("idempotency_key"))
        if not self.honours_key:
            # This ai-toolkit ignored the key: a resend would make a second task.
            log.error("ai-toolkit did not store the Idempotency-Key for case %s", case_id)
        return data["uid"]

    async def status(self, task_uid: str) -> TaskState:
        async with self._http() as http:
            response = await http.get(f"{self._base_url}/transcribes/{task_uid}")
        _raise_for_status(response)
        data = response.json()
        return TaskState(
            status=data.get("task_status", ""),
            failure_code=data.get("failure_code"),
            usage_id=data.get("usage_id"),
        )

    async def result(self, task_uid: str) -> str:
        async with self._http() as http:
            response = await http.get(f"{self._base_url}/transcribes/{task_uid}/result")
        _raise_for_status(response)
        return response.text


def _raise_for_status(response: httpx.Response) -> None:
    if response.status_code < 400:
        return
    # Rate limits and server errors may pass later; other client errors will not.
    retryable = response.status_code == 429 or response.status_code >= 500
    raise ToolkitError(response.status_code, retryable=retryable)
