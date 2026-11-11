"""The library (کتابخانه): project -> source -> text -> note.

Only the shape and the storage for now. A project is the user's folder; the
default project is the public space when the user does not choose one.
"""

from datetime import datetime

from beanie import Document
from pydantic import Field
from pymongo import ASCENDING, IndexModel

from mirza_core.case.models import STRING_ONLY, utcnow


class Project(Document):
    owner_id: str
    slug: str = "default"
    created_at: datetime = Field(default_factory=utcnow)

    class Settings:
        name = "projects"
        # One default project per owner, even when two first messages arrive together.
        indexes = [
            IndexModel([("owner_id", ASCENDING), ("slug", ASCENDING)], unique=True),
        ]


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
        indexes = [
            IndexModel(
                [("case_id", ASCENDING)],
                unique=True,
                partialFilterExpression={"case_id": STRING_ONLY},
            ),
        ]


class Text(Document):
    owner_id: str
    source_id: str
    body: str
    language: str | None = None
    created_at: datetime = Field(default_factory=utcnow)

    class Settings:
        name = "texts"
        # One text per source for now. Versions come with the edit history (piece 2).
        indexes = [IndexModel([("source_id", ASCENDING)], unique=True)]


class Note(Document):
    owner_id: str
    text_id: str
    body: str
    created_at: datetime = Field(default_factory=utcnow)

    class Settings:
        name = "notes"
        indexes = [IndexModel([("text_id", ASCENDING)])]
