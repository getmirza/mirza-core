"""Library shape: project -> source -> text -> note, stored once per case."""

import asyncio

import pytest

from mirza_core.library.models import Note, Project, Source, Text
from mirza_core.library.save import save_transcript
from mirza_core.store import connect


def test_transcript_is_saved_once_under_the_default_project(mongo_url, db_name):
    async def scenario():
        await connect(mongo_url, db_name)
        first = await save_transcript(
            owner_id="user-1",
            case_id="case-a",
            kind="voice",
            file_url="https://media.example/a.ogg",
            body="سلام",
        )
        # A retried activity saves the same case again: nothing is duplicated.
        second = await save_transcript(
            owner_id="user-1",
            case_id="case-a",
            kind="voice",
            file_url="https://media.example/a.ogg",
            body="سلام",
        )
        assert first.id == second.id
        assert await Project.count() == 1
        assert await Source.count() == 1
        assert await Text.count() == 1

        source = await Source.find_one(Source.case_id == "case-a")
        project = await Project.find_one(Project.owner_id == "user-1")
        assert source.project_id == str(project.id)
        assert first.source_id == str(source.id)

        note = Note(owner_id="user-1", text_id=str(first.id), body="نکته")
        await note.insert()
        assert await Note.count() == 1

    asyncio.run(scenario())


def test_two_cases_share_the_default_project(mongo_url, db_name):
    async def scenario():
        await connect(mongo_url, db_name)
        await save_transcript("user-1", "case-a", "voice", "https://x/a.ogg", "یک")
        await save_transcript("user-1", "case-b", "audio", "https://x/b.mp3", "دو")
        assert await Project.count() == 1
        assert await Source.count() == 2
        assert await Text.count() == 2

    asyncio.run(scenario())


def test_concurrent_first_voices_share_one_default_project(mongo_url, db_name):
    async def scenario():
        await connect(mongo_url, db_name)
        await asyncio.gather(
            *[
                save_transcript("user-1", f"case-{i}", "voice", "https://x/a.ogg", f"t{i}")
                for i in range(6)
            ]
        )
        assert await Project.count() == 1
        assert await Source.count() == 6
        assert await Text.count() == 6

    asyncio.run(scenario())


def test_concurrent_identical_saves_make_one_source_and_one_text(mongo_url, db_name):
    async def scenario():
        await connect(mongo_url, db_name)
        results = await asyncio.gather(
            *[
                save_transcript("user-1", "case-a", "voice", "https://x/a.ogg", "same")
                for _ in range(6)
            ]
        )
        assert len({text.id for text in results}) == 1
        assert await Source.count() == 1
        assert await Text.count() == 1

    asyncio.run(scenario())


def test_racing_default_project_lookups_still_make_one_project(mongo_url, db_name, monkeypatch):
    """Force the race: every caller looks before any caller inserts (a barrier)."""
    from mirza_core.library import save as save_module

    async def scenario():
        await connect(mongo_url, db_name)
        contenders = 4
        barrier = asyncio.Barrier(contenders)
        original_find = save_module._find_default
        looks = 0

        async def find_then_wait(owner_id):
            nonlocal looks
            looks += 1
            if looks <= contenders:
                await barrier.wait()  # all four saw "no project" before any insert
                return None
            return await original_find(owner_id)

        monkeypatch.setattr(save_module, "_find_default", find_then_wait)
        projects = await asyncio.gather(
            *[save_module.default_project("user-1") for _ in range(contenders)]
        )
        assert len({project.id for project in projects}) == 1
        assert await Project.count() == 1

    asyncio.run(scenario())


def test_database_refuses_a_second_text_for_the_same_source(mongo_url, db_name):
    from pymongo.errors import DuplicateKeyError

    async def scenario():
        await connect(mongo_url, db_name)
        first = await save_transcript("user-1", "case-a", "voice", "https://x/a.ogg", "one")
        with pytest.raises(DuplicateKeyError):
            await Text(owner_id="user-1", source_id=first.source_id, body="two").insert()

    asyncio.run(scenario())
