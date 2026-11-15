"""The ai-toolkit boundary: request shape, status mapping, and error classes.

These tests use an httpx mock transport, so they check what the core sends to
the real ai-toolkit routes (POST /transcribes, GET /transcribes/{uid},
GET /transcribes/{uid}/result) without any network.
"""

import asyncio
import json

import httpx
import pytest

from mirza_core.toolkit.client import (
    AiToolkitClient,
    SubmitAmbiguous,
    TaskState,
    ToolkitError,
    submit_key,
)

BASE = "https://toolkit.example/api/ai/v1"
KEY = "test-key-not-real"


def _client(handler) -> AiToolkitClient:
    return AiToolkitClient(BASE, KEY, transport=httpx.MockTransport(handler))


def test_submit_sends_key_user_and_case_and_returns_uid():
    seen = {}

    def handler(request: httpx.Request) -> httpx.Response:
        seen["method"] = request.method
        seen["url"] = str(request.url)
        seen["key"] = request.headers.get("x-api-key")
        seen["body"] = json.loads(request.content)
        return httpx.Response(201, json={"uid": "t-1", "task_status": "init"})

    uid = asyncio.run(
        _client(handler).submit(
            file_url="https://media.example/a.ogg",
            user_id="user-1",
            case_id="case-a",
            model="mirza-stt",
            idempotency_key="mirza-core:case-a:transcribe",
        )
    )
    assert uid == "t-1"
    assert seen["method"] == "POST"
    assert seen["url"] == f"{BASE}/transcribes"
    assert seen["key"] == KEY
    assert seen["body"] == {
        "file_url": "https://media.example/a.ogg",
        "model": "mirza-stt",
        "user_id": "user-1",
        "meta_data": {"case_id": "case-a"},
    }


def test_status_reports_pending_done_and_failed():
    states = iter(
        [
            {"task_status": "processing"},
            {"task_status": "completed", "usage_id": "u-1"},
            {"task_status": "error", "failure_code": "media_unreadable"},
        ]
    )

    def handler(request: httpx.Request) -> httpx.Response:
        assert request.url.path == "/api/ai/v1/transcribes/t-1"
        return httpx.Response(200, json=next(states))

    client = _client(handler)
    pending = asyncio.run(client.status("t-1"))
    done = asyncio.run(client.status("t-1"))
    failed = asyncio.run(client.status("t-1"))
    assert (pending.status, pending.failure_code) == ("processing", None)
    assert (done.status, done.usage_id) == ("completed", "u-1")
    assert (failed.status, failed.failure_code) == ("error", "media_unreadable")


def test_result_returns_the_plain_text():
    def handler(request: httpx.Request) -> httpx.Response:
        assert request.url.path == "/api/ai/v1/transcribes/t-1/result"
        return httpx.Response(200, text="سلام دنیا")

    assert asyncio.run(_client(handler).result("t-1")) == "سلام دنیا"


def test_client_error_is_not_retryable_and_hides_the_key():
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(401, json={"detail": "bad key"})

    with pytest.raises(ToolkitError) as info:
        asyncio.run(
            _client(handler).submit(
                file_url="https://media.example/a.ogg",
                user_id="user-1",
                case_id="case-a",
                model="mirza-stt",
                idempotency_key="mirza-core:case-a:transcribe",
            )
        )
    assert info.value.status_code == 401
    assert info.value.retryable is False
    assert KEY not in str(info.value)


@pytest.mark.parametrize("status_code", [429, 500, 503])
def test_server_side_errors_are_retryable(status_code):
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(status_code, json={"detail": "busy"})

    with pytest.raises(ToolkitError) as info:
        asyncio.run(_client(handler).status("t-1"))
    assert info.value.retryable is True


def _submit(client):
    return asyncio.run(
        client.submit(
            file_url="https://media.example/a.ogg",
            user_id="user-1",
            case_id="case-a",
            model="mirza-stt",
            idempotency_key="mirza-core:case-a:transcribe",
        )
    )


def test_submit_timeout_after_send_is_ambiguous():
    def handler(request):
        raise httpx.ReadTimeout("no answer", request=request)

    with pytest.raises(SubmitAmbiguous):
        _submit(_client(handler))


def test_submit_server_error_is_ambiguous_because_it_may_have_been_accepted():
    def handler(request):
        return httpx.Response(500, json={"detail": "boom"})

    with pytest.raises(SubmitAmbiguous):
        _submit(_client(handler))


def test_submit_connection_refused_is_safe_to_retry():
    def handler(request):
        raise httpx.ConnectError("refused", request=request)

    with pytest.raises(ToolkitError) as info:
        _submit(_client(handler))
    assert info.value.retryable is True


def test_submit_rate_limit_is_safe_to_retry():
    def handler(request):
        return httpx.Response(429, json={"detail": "slow"})

    with pytest.raises(ToolkitError) as info:
        _submit(_client(handler))
    assert info.value.retryable is True


def test_done_is_not_a_finished_status():
    # The result route answers a placeholder unless the task is "completed".
    assert TaskState(status="done").done is False
    assert TaskState(status="completed").done is True


def test_submit_names_the_case_in_an_idempotency_key():
    seen = {}

    def handler(request):
        seen["key"] = request.headers.get("Idempotency-Key")
        return httpx.Response(201, json={"uid": "t-1", "idempotency_key": "stored"})

    assert _submit(_client(handler)) == "t-1"
    assert seen["key"] == "mirza-core:case-a:transcribe"
    assert submit_key("case-a") == seen["key"]


def test_a_repeat_answered_with_the_first_task_returns_its_uid():
    def handler(request):
        return httpx.Response(200, json={"uid": "t-first", "idempotency_key": "stored"})

    assert _submit(_client(handler)) == "t-first"


def test_an_ai_toolkit_that_ignores_the_key_is_logged(caplog):
    def handler(request):
        return httpx.Response(201, json={"uid": "t-1", "task_status": "init"})

    with caplog.at_level("ERROR", logger="mirza_core.toolkit"):
        _submit(_client(handler))
    assert "did not store the Idempotency-Key" in caplog.text


def test_resending_is_off_until_it_is_turned_on():
    from mirza_core.settings import Settings

    env = {
        "MIRZA_CORE_MONGO_URL": "m",
        "MIRZA_CORE_TOOLKIT_URL": "u",
        "MIRZA_CORE_TOOLKIT_API_KEY": "k",
    }
    assert Settings.from_env(env).idempotent_submit is False
    assert Settings.from_env({**env, "MIRZA_CORE_IDEMPOTENT_SUBMIT": "true"}).idempotent_submit
