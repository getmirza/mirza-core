"""Intake, case record and the "what happened" answer.

Promise 1 and 2 of the next-version plan start here: a message that arrives
twice makes one case, and the case always shows where it is.
"""

import asyncio

import pytest

from mirza_core.case.models import Case
from mirza_core.case.view import what_happened
from mirza_core.intake.accept import InboundVoice, accept, resume_unfinished
from mirza_core.store import connect


class RecordingStarter:
    """Stands in for Temporal: remembers which cases were asked to start."""

    def __init__(self):
        self.started: list[str] = []

    async def start(self, case_id: str) -> None:
        self.started.append(case_id)


def _voice(message_id: str = "9") -> InboundVoice:
    return InboundVoice(
        channel="telegram",
        chat_id="111",
        message_id=message_id,
        user_id="user-1",
        kind="voice",
        file_url="https://media.example/a.ogg",
    )


def test_same_message_twice_makes_one_case(mongo_url, db_name):
    async def scenario():
        await connect(mongo_url, db_name)
        starter = RecordingStarter()
        first = await accept(_voice(), starter)
        second = await accept(_voice(), starter)
        assert first.id == second.id
        assert await Case.count() == 1
        assert starter.started == [str(first.id), str(first.id)]

    asyncio.run(scenario())


def test_new_case_starts_with_received_step(mongo_url, db_name):
    async def scenario():
        await connect(mongo_url, db_name)
        starter = RecordingStarter()
        case = await accept(_voice(), starter)
        assert case.status == "received"
        assert case.kind == "voice"
        assert [step.name for step in case.steps] == ["received"]
        assert case.steps[0].status == "done"

    asyncio.run(scenario())


def test_unknown_kind_is_refused_before_anything_is_stored(mongo_url, db_name):
    async def scenario():
        await connect(mongo_url, db_name)
        message = InboundVoice(
            channel="telegram",
            chat_id="111",
            message_id="10",
            user_id="user-1",
            kind="video_note",
            file_url="https://media.example/v.mp4",
        )
        with pytest.raises(ValueError):
            await accept(message, RecordingStarter())
        assert await Case.count() == 0

    asyncio.run(scenario())


def test_what_happened_answers_with_status_and_steps(mongo_url, db_name):
    async def scenario():
        await connect(mongo_url, db_name)
        case = await accept(_voice(), RecordingStarter())
        report = await what_happened("user-1")
        assert report is not None
        assert report.case_code == str(case.id)[-8:]
        assert report.status == "received"
        assert [step["name"] for step in report.steps] == ["received"]
        assert await what_happened("someone-else") is None

    asyncio.run(scenario())


def test_resume_starts_only_unfinished_cases(mongo_url, db_name):
    async def scenario():
        await connect(mongo_url, db_name)
        # Accepted, then the core died before the workflow started.
        unstarted = await accept(_voice("1"), RecordingStarter())
        done = await accept(_voice("2"), RecordingStarter())
        done.status = "completed"
        await done.save()
        failed = await accept(_voice("3"), RecordingStarter())
        failed.status = "failed"
        await failed.save()

        starter = RecordingStarter()
        resumed = await resume_unfinished(starter)
        assert resumed == 1
        assert starter.started == [str(unstarted.id)]

    asyncio.run(scenario())


def test_concurrent_identical_accepts_make_one_case(mongo_url, db_name):
    async def scenario():
        await connect(mongo_url, db_name)
        starter = RecordingStarter()
        cases = await asyncio.gather(*[accept(_voice("55"), starter) for _ in range(5)])
        assert len({case.id for case in cases}) == 1
        assert await Case.count() == 1

    asyncio.run(scenario())


@pytest.mark.parametrize(
    "url",
    [
        "https://api.telegram.org/file/bot123456:AAHk_abcdefghijklmnopqrstuvwxyz12345/voice.oga",
        "https://media.example/a.oga?token=123456:AAHk_abcdefghijklmnopqrstuvwxyz12345",
    ],
)
def test_a_channel_secret_in_the_file_url_is_refused(mongo_url, db_name, url):
    async def scenario():
        await connect(mongo_url, db_name)
        message = InboundVoice(
            channel="telegram",
            chat_id="111",
            message_id="77",
            user_id="user-1",
            kind="voice",
            file_url=url,
        )
        with pytest.raises(ValueError):
            await accept(message, RecordingStarter())
        assert await Case.count() == 0

    asyncio.run(scenario())
