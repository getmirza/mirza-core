"""The library (کتابخانه): project -> source -> text -> note.

Only the shape and the storage for now. A project is the user's folder; the
default project is the public space when the user does not choose one.
"""

from datetime import datetime

from beanie import Document
from pydantic import Field
from pymongo import ASCENDING, IndexModel

from mirza_core.case.models import utcnow


class Project(Document):
    owner_id: str
    slug: str = "default"
    created_at: datetime = Field(default_factory=utcnow)

    class Settings:
        name = "projects"
        indexes = [IndexModel([("owner_id", ASCENDING), ("slug", ASCENDING)])]


class Source(Document):
    owner_id: str
    project_id: str
    kind: str
    file_url: str
    # The case that brought this source in. One source per case.
    case_id: str | None = None
    created_at: datetime = Field(default_factory=utcnow)

    class Settings:
        name = "sources"
        indexes = [IndexModel([("case_id", ASCENDING)], unique=True, sparse=True)]


class Text(Document):
    owner_id: str
    source_id: str
    body: str
    language: str | None = None
    created_at: datetime = Field(default_factory=utcnow)

    class Settings:
        name = "texts"
        indexes = [IndexModel([("source_id", ASCENDING)])]


class Note(Document):
    owner_id: str
    text_id: str
    body: str
    created_at: datetime = Field(default_factory=utcnow)

    class Settings:
        name = "notes"
        indexes = [IndexModel([("text_id", ASCENDING)])]
