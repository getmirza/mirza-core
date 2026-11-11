"""Mirza's promises to the user (docs/NEXT_VERSION_PLAN_2026-10.md, section 2), as behaviour.

Each test states one promise in its name and checks it from the outside:
a message goes in (accept), the user asks "what happened?" (what_happened),
and the fake ai-toolkit records what was billed. The tests do not look at
internal functions, so the same checks can be pointed at a deployed core
later by replacing the rig.

Covered by this slice: promises 1, 2, 4, 6 (for the voice-to-text job), and
9 (for the worker process only; see test_restart.py). The rest are listed in
docs/reading-guide/0.3-promises.md.
"""

import asyncio

from bson import ObjectId
from harness import FakeToolkit, core_rig, is_final, wait_for_case

from mirza_core.case.view import what_happened
from mirza_core.library.models import Text


async def _until(check) -> None:
    while not check():
        await asyncio.sleep(0.02)


def test_promise_1_every_request_ends_with_a_result_or_a_named_reason(mongo_url, db_name):
    async def scenario():
        ok = FakeToolkit(polls_before_done=1, text="نتیجه")
        async with core_rig(mongo_url, db_name, toolkit=ok) as rig:
            case = await rig.submit_voice(message_id="1")
            done = await wait_for_case(case.id, is_final)
            assert done.status == "completed"
            assert done.text_id is not None
        ok.close()

        bad = FakeToolkit(error_code="media_unreadable")
        async with core_rig(mongo_url, db_name, toolkit=bad) as rig:
            case = await rig.submit_voice(message_id="2")
            done = await wait_for_case(case.id, is_final)
            assert done.status == "failed"
            # The user is told why, with the same reason the admin sees.
            report = await what_happened("user-1")
            assert report.failure_code == "media_unreadable"
        bad.close()

    asyncio.run(scenario())


def test_promise_2_nothing_is_done_or_billed_twice_when_a_message_repeats(mongo_url, db_name):
    async def scenario():
        toolkit = FakeToolkit(polls_before_done=1)
        async with core_rig(mongo_url, db_name, toolkit=toolkit) as rig:
            first = await rig.submit_voice(message_id="7")
            again = await rig.submit_voice(message_id="7")
            third = await rig.submit_voice(message_id="7")
            assert first.id == again.id == third.id
            await wait_for_case(first.id, is_final)
            await asyncio.sleep(0.3)  # give a duplicate workflow time to show up
            assert len(toolkit.submissions) == 1
        toolkit.close()

    asyncio.run(scenario())


def test_promise_4_a_voice_without_instructions_is_transcribed(mongo_url, db_name):
    async def scenario():
        toolkit = FakeToolkit(polls_before_done=1, text="پیام صوتی")
        async with core_rig(mongo_url, db_name, toolkit=toolkit) as rig:
            case = await rig.submit_voice(message_id="4")
            done = await wait_for_case(case.id, is_final)
        toolkit.close()
        # No question, no button, no model choice: the default job for voice runs.
        assert done.status == "completed"
        assert [step.name for step in done.steps] == ["received", "submit", "transcribe"]
        assert toolkit.submissions[0]["model"] == "mirza-stt"
        text = await Text.get(ObjectId(done.text_id))
        assert text.body == "پیام صوتی"

    asyncio.run(scenario())


def test_promise_6_the_user_can_see_where_the_job_is(mongo_url, db_name):
    async def scenario():
        toolkit = FakeToolkit(polls_before_done=30)
        async with core_rig(mongo_url, db_name, toolkit=toolkit, poll_seconds=0.05) as rig:
            case = await rig.submit_voice(message_id="6")
            # While the toolkit works, "what happened?" shows the step in progress.
            await asyncio.wait_for(_until(lambda: toolkit.polls >= 3), timeout=30)
            in_progress = await what_happened("user-1")
            assert in_progress.status == "transcribing"
            states = {s["name"]: s["status"] for s in in_progress.steps}
            assert states["submit"] == "done"
            assert states["transcribe"] == "running"

            await wait_for_case(case.id, is_final)
            finished = await what_happened("user-1")
            assert finished.status == "completed"
            assert all(s["seconds"] is not None for s in finished.steps)
        toolkit.close()

    asyncio.run(scenario())
