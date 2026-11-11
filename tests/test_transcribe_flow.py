"""One complete job: voice -> text, through Temporal, with the fake ai-toolkit.

These run the real workflow and activity in a Temporal dev server. The
restart behaviour is in test_restart.py.
"""

import asyncio

from bson import ObjectId
from harness import FakeToolkit, core_rig, is_final, wait_for_case

from mirza_core.case.view import what_happened
from mirza_core.library.models import Source, Text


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
