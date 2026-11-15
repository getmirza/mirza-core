"""One complete job: voice -> text, through Temporal, with the fake ai-toolkit.

These run the real workflow and activity in a Temporal dev server. The
restart behaviour is in test_restart.py.
"""

import asyncio

from bson import ObjectId
from harness import FakeToolkit, core_rig, is_final, wait_for_case

from mirza_core.case.models import Case
from mirza_core.case.view import what_happened
from mirza_core.library.models import Source, Text
from mirza_core.store import connect


def test_voice_becomes_text_and_the_case_completes(mongo_url, db_name):
    async def scenario():
        toolkit = FakeToolkit(polls_before_done=2, text="سلام دنیا")
        try:
            async with core_rig(mongo_url, db_name, toolkit=toolkit) as rig:
                case = await rig.submit_voice()
                done = await wait_for_case(case.id, is_final)
                assert done.status == "completed"

                text = await Text.get(ObjectId(done.text_id))
                assert text.body == "سلام دنیا"
                source = await Source.find_one(Source.case_id == str(done.id))
                assert text.source_id == str(source.id)

                # One billed creation, made for the user who sent the voice.
                assert len(toolkit.submissions) == 1
                assert toolkit.submissions[0]["user_id"] == "user-1"
                assert toolkit.submissions[0]["meta_data"] == {"case_id": str(done.id)}

                report = await what_happened("user-1")
                assert report.status == "completed"
                assert [s["name"] for s in report.steps] == ["received", "submit", "transcribe"]
                assert all(s["status"] == "done" for s in report.steps)
        finally:
            toolkit.close()

    asyncio.run(scenario())


def test_toolkit_rejection_ends_as_a_clear_failure(mongo_url, db_name):
    async def scenario():
        toolkit = FakeToolkit(error_code="media_unreadable")
        try:
            async with core_rig(mongo_url, db_name, toolkit=toolkit) as rig:
                case = await rig.submit_voice()
                done = await wait_for_case(case.id, is_final)
                assert done.status == "failed"
                assert done.failure_code == "media_unreadable"
                assert done.text_id is None
                assert await Text.count() == 0
                # Not retried: a rejected file would be rejected again and billed nothing.
                assert len(toolkit.submissions) == 1

                report = await what_happened("user-1")
                assert report.status == "failed"
                assert report.failure_code == "media_unreadable"
                states = {s["name"]: s["status"] for s in report.steps}
                assert states == {"received": "done", "submit": "done", "transcribe": "failed"}
        finally:
            toolkit.close()

    asyncio.run(scenario())


def test_same_message_twice_is_billed_once(mongo_url, db_name):
    async def scenario():
        toolkit = FakeToolkit(polls_before_done=1)
        try:
            async with core_rig(mongo_url, db_name, toolkit=toolkit) as rig:
                first = await rig.submit_voice(message_id="42")
                second = await rig.submit_voice(message_id="42")
                assert first.id == second.id
                await wait_for_case(first.id, is_final)
                # Give a duplicate workflow every chance to show up.
                await asyncio.sleep(0.5)
                assert len(toolkit.submissions) == 1
        finally:
            toolkit.close()

    asyncio.run(scenario())


def _voice_message(message_id: str = "9"):
    from mirza_core.intake.accept import InboundVoice

    return InboundVoice(
        channel="telegram",
        chat_id="111",
        message_id=message_id,
        user_id="user-1",
        kind="voice",
        file_url="https://media.example/a.ogg",
    )


def test_status_outage_is_waited_out_and_the_job_completes(mongo_url, db_name):
    async def scenario():
        toolkit = FakeToolkit(polls_before_done=2, status_fail_polls=8)
        try:
            async with core_rig(
                mongo_url, db_name, toolkit=toolkit, outage_budget_seconds=60
            ) as rig:
                case = await rig.submit_voice()
                done = await wait_for_case(case.id, is_final)
                assert done.status == "completed", done.failure_code
                assert toolkit.failed_polls == 8
                assert len(toolkit.submissions) == 1
        finally:
            toolkit.close()

    asyncio.run(scenario())


def test_outage_longer_than_the_budget_is_a_named_failure(mongo_url, db_name):
    async def scenario():
        toolkit = FakeToolkit(status_fail_polls=10**9)
        try:
            async with core_rig(
                mongo_url, db_name, toolkit=toolkit, outage_budget_seconds=1
            ) as rig:
                case = await rig.submit_voice()
                done = await wait_for_case(case.id, is_final, timeout=60)
                assert done.status == "failed"
                assert done.failure_code == "toolkit_unreachable"
                assert len(toolkit.submissions) == 1
        finally:
            toolkit.close()

    asyncio.run(scenario())


def test_ambiguous_submit_fails_clearly_and_is_never_resubmitted(mongo_url, db_name):
    async def scenario():
        toolkit = FakeToolkit(submit_mode="accept_then_500")
        try:
            async with core_rig(mongo_url, db_name, toolkit=toolkit) as rig:
                case = await rig.submit_voice()
                done = await wait_for_case(case.id, is_final)
                assert done.status == "failed"
                assert done.failure_code == "submit_ambiguous"
                assert "ارسال نامطمئن" in done.failure_message
                await asyncio.sleep(0.5)
                assert len(toolkit.submissions) == 1
        finally:
            toolkit.close()

    asyncio.run(scenario())


def test_lost_submit_answer_is_resent_and_billed_once(mongo_url, db_name):
    """ai-toolkit made the task but its answer was a 500; the resend names the same task."""

    async def scenario():
        toolkit = FakeToolkit(polls_before_done=1)
        try:
            async with core_rig(mongo_url, db_name, toolkit=toolkit, idempotent_submit=True) as rig:
                warm = await wait_for_case((await rig.submit_voice("1")).id, is_final)
                assert warm.status == "completed"  # its answer showed the key is stored
                toolkit.submit_mode = "accept_then_500"
                done = await wait_for_case((await rig.submit_voice("2")).id, is_final)
                assert done.status == "completed", done.failure_code
                assert len(toolkit.submissions) == 2  # one task per case, one charge each
                assert toolkit.replays >= 1
                assert done.provider_task_uid == "task-2"
        finally:
            toolkit.close()

    asyncio.run(scenario())


def test_task_id_not_saved_is_resent_and_billed_once(mongo_url, db_name, monkeypatch):
    """The task was made but saving its id failed; the resend gets the same id back."""
    from mirza_core.activities import transcribe as activity

    real = activity.retry_action
    calls = {"n": 0}

    async def first_save_dies(action, **kwargs):
        calls["n"] += 1
        if calls["n"] == 1:
            raise RuntimeError("database down")
        return await real(action, **kwargs)

    monkeypatch.setattr(activity, "retry_action", first_save_dies)

    async def scenario():
        toolkit = FakeToolkit(polls_before_done=1)
        try:
            async with core_rig(mongo_url, db_name, toolkit=toolkit, idempotent_submit=True) as rig:
                case = await rig.submit_voice()
                done = await wait_for_case(case.id, is_final)
                assert done.status == "completed", done.failure_code
                assert len(toolkit.submissions) == 1
                assert toolkit.replays == 1
        finally:
            toolkit.close()

    asyncio.run(scenario())


def test_no_resend_once_ai_toolkit_is_seen_ignoring_the_key(mongo_url, db_name):
    """After a rollback to an ai-toolkit without the key, a lost answer fails as before."""

    async def scenario():
        toolkit = FakeToolkit(polls_before_done=1, honours_key=False)
        try:
            async with core_rig(mongo_url, db_name, toolkit=toolkit, idempotent_submit=True) as rig:
                first = await wait_for_case((await rig.submit_voice("1")).id, is_final)
                assert first.status == "completed"  # its answer showed the key was ignored
                toolkit.submit_mode = "accept_then_500"
                second = await wait_for_case((await rig.submit_voice("2")).id, is_final)
                assert second.status == "failed"
                assert second.failure_code == "submit_ambiguous"
                await asyncio.sleep(0.5)
                assert len(toolkit.submissions) == 2  # no second task for case 2
        finally:
            toolkit.close()

    asyncio.run(scenario())


def test_resending_stops_after_the_outage_budget(mongo_url, db_name):
    async def scenario():
        toolkit = FakeToolkit(polls_before_done=1)
        try:
            async with core_rig(
                mongo_url,
                db_name,
                toolkit=toolkit,
                idempotent_submit=True,
                outage_budget_seconds=1,
            ) as rig:
                await wait_for_case((await rig.submit_voice("1")).id, is_final)
                toolkit.submit_mode = "always_500"
                case = await rig.submit_voice("2")
                done = await wait_for_case(case.id, is_final, timeout=60)
                assert done.status == "failed"
                assert done.failure_code == "submit_ambiguous"
                assert len(toolkit.submissions) == 2  # every resend named case 2's task
                assert toolkit.replays >= 1
        finally:
            toolkit.close()

    asyncio.run(scenario())


def test_no_resend_before_any_answer_after_a_restart(mongo_url, db_name):
    """Right after a worker starts it is not yet known that ai-toolkit stores the key."""

    async def scenario():
        toolkit = FakeToolkit(submit_mode="accept_then_500")
        try:
            async with core_rig(mongo_url, db_name, toolkit=toolkit, idempotent_submit=True) as rig:
                done = await wait_for_case((await rig.submit_voice()).id, is_final)
                assert done.failure_code == "submit_ambiguous"
                await asyncio.sleep(0.5)
                assert len(toolkit.submissions) == 1
                assert toolkit.replays == 0
        finally:
            toolkit.close()

    asyncio.run(scenario())


def test_rate_limited_submit_is_safe_to_retry(mongo_url, db_name):
    async def scenario():
        toolkit = FakeToolkit(polls_before_done=1, submit_mode="reject_429_once")
        try:
            async with core_rig(mongo_url, db_name, toolkit=toolkit) as rig:
                case = await rig.submit_voice()
                done = await wait_for_case(case.id, is_final)
                assert done.status == "completed", done.failure_code
                assert len(toolkit.submissions) == 1
        finally:
            toolkit.close()

    asyncio.run(scenario())


def test_unknown_status_that_never_moves_is_capped(mongo_url, db_name):
    async def scenario():
        toolkit = FakeToolkit(status_override="paused")
        try:
            async with core_rig(
                mongo_url, db_name, toolkit=toolkit, unknown_budget_seconds=1
            ) as rig:
                case = await rig.submit_voice()
                done = await wait_for_case(case.id, is_final, timeout=60)
                assert done.status == "failed"
                assert done.failure_code == "toolkit_stalled"
        finally:
            toolkit.close()

    asyncio.run(scenario())


def test_workflow_closed_while_case_unfinished_marks_it_failed(mongo_url, db_name):
    from harness import TASK_QUEUE
    from temporalio.testing import WorkflowEnvironment

    from mirza_core.intake.accept import accept, resume_unfinished
    from mirza_core.workflows.start import TemporalStarter

    async def scenario():
        await connect(mongo_url, db_name)
        # No worker runs here: the case stays received, its workflow stays running.
        async with await WorkflowEnvironment.start_local() as env:
            starter = TemporalStarter(env.client, task_queue=TASK_QUEUE)
            case = await accept(_voice_message("300"), starter)
            await resume_unfinished(starter)
            assert (await Case.get(case.id)).status == "received"

            await env.client.get_workflow_handle(f"case:{case.id}").terminate("test")
            await resume_unfinished(starter)
            closed = await Case.get(case.id)
            assert closed.status == "failed"
            assert closed.failure_code == "workflow_closed"

    asyncio.run(scenario())


def test_task_id_save_is_retried_in_place_not_resubmitted(mongo_url, db_name):
    from mirza_core.retry import retry_action

    async def scenario():
        calls = []

        async def flaky_save():
            calls.append(1)
            if len(calls) < 3:
                raise OSError("mongo hiccup")
            return "saved"

        assert await retry_action(flaky_save, attempts=5, pause_seconds=0) == "saved"
        assert len(calls) == 3

        async def dead_save():
            raise OSError("mongo down")

        import pytest

        with pytest.raises(OSError):
            await retry_action(dead_save, attempts=3, pause_seconds=0)

    asyncio.run(scenario())
