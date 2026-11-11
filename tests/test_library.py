"""Library shape: project -> source -> text -> note, stored once per case."""

import asyncio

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
