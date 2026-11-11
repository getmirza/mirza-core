"""Save a finished transcript into the library. Safe to call again for the same case."""

from mirza_core.library.models import Project, Source, Text


async def default_project(owner_id: str) -> Project:
    project = await Project.find_one(Project.owner_id == owner_id, Project.slug == "default")
    if project is None:
        project = await Project(owner_id=owner_id, slug="default").insert()
    return project


async def save_transcript(owner_id: str, case_id: str, kind: str, file_url: str, body: str) -> Text:
    """Return the text of this case, creating the source and text only the first time."""
    source = await Source.find_one(Source.case_id == case_id)
    if source is None:
        project = await default_project(owner_id)
        source = await Source(
            owner_id=owner_id,
            project_id=str(project.id),
            kind=kind,
            file_url=file_url,
            case_id=case_id,
        ).insert()
    text = await Text.find_one(Text.source_id == str(source.id))
    if text is None:
        text = await Text(owner_id=owner_id, source_id=str(source.id), body=body).insert()
    return text
