"""Save a finished transcript into the library. Safe to call again, and concurrently.

Two saves that race (two first voices, or a retry while the first attempt is
still running) both look, find nothing, and try to insert. The unique indexes
let exactly one insert win; the loser reads the winner's document.
"""

from pymongo.errors import DuplicateKeyError

from mirza_core.library.models import Project, Source, Text


async def default_project(owner_id: str) -> Project:
    existing = await _find_default(owner_id)
    if existing is not None:
        return existing
    try:
        return await Project(owner_id=owner_id, slug="default").insert()
    except DuplicateKeyError:
        return await _find_default(owner_id)


async def _find_default(owner_id: str) -> Project | None:
    return await Project.find_one(Project.owner_id == owner_id, Project.slug == "default")


async def save_transcript(owner_id: str, case_id: str, kind: str, file_url: str, body: str) -> Text:
    """Return the text of this case, creating the source and text only the first time."""
    source = await _source_for_case(owner_id, case_id, kind, file_url)
    return await _text_for_source(owner_id, source, body)


async def _source_for_case(owner_id: str, case_id: str, kind: str, file_url: str) -> Source:
    existing = await Source.find_one(Source.case_id == case_id)
    if existing is not None:
        return existing
    project = await default_project(owner_id)
    try:
        return await Source(
            owner_id=owner_id,
            project_id=str(project.id),
            kind=kind,
            file_url=file_url,
            case_id=case_id,
        ).insert()
    except DuplicateKeyError:
        return await Source.find_one(Source.case_id == case_id)


async def _text_for_source(owner_id: str, source: Source, body: str) -> Text:
    existing = await Text.find_one(Text.source_id == str(source.id))
    if existing is not None:
        return existing
    try:
        return await Text(owner_id=owner_id, source_id=str(source.id), body=body).insert()
    except DuplicateKeyError:
        return await Text.find_one(Text.source_id == str(source.id))
