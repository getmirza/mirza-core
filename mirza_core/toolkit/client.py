"""The one boundary between the core and ai-toolkit.

Everything that calls a model goes through ai-toolkit, and the core only says
who pays (the user the job is for). Tests use a fake that implements the same
Protocol; the real client below is what production uses.

Routes used (ai-toolkit, see apps/transcribe/README.md):
  POST {base}/transcribes               create a task (this is what is billed)
  GET  {base}/transcribes/{uid}         task status
  GET  {base}/transcribes/{uid}/result  the text, when completed
"""

from dataclasses import dataclass
from typing import Protocol

import httpx

DONE_STATUSES = {"completed", "done"}
FAILED_STATUSES = {"error"}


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
    """ai-toolkit answered with an HTTP error. The message never carries the key."""

    def __init__(self, status_code: int, retryable: bool):
        super().__init__(f"ai-toolkit answered HTTP {status_code}")
        self.status_code = status_code
        self.retryable = retryable


class TranscriptionClient(Protocol):
    async def submit(self, *, file_url: str, user_id: str, case_id: str, model: str) -> str: ...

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

    def _http(self) -> httpx.AsyncClient:
        return httpx.AsyncClient(
            headers={"x-api-key": self._api_key},
            timeout=self._timeout,
            transport=self._transport,
        )

    async def submit(self, *, file_url: str, user_id: str, case_id: str, model: str) -> str:
        body = {
            "file_url": file_url,
            "model": model,
            "user_id": user_id,  # the key acts on behalf of this user, so they pay
            "meta_data": {"case_id": case_id},
        }
        async with self._http() as http:
            response = await http.post(f"{self._base_url}/transcribes", json=body)
        _raise_for_status(response)
        return response.json()["uid"]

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
