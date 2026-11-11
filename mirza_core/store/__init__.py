"""Connect to MongoDB and register the document models (Beanie)."""

from beanie import init_beanie
from pymongo import AsyncMongoClient
from pymongo.asynchronous.database import AsyncDatabase

from mirza_core.case.models import Case
from mirza_core.library.models import Note, Project, Source, Text

DOCUMENT_MODELS = [Case, Project, Source, Text, Note]


async def connect(url: str, db_name: str) -> AsyncDatabase:
    """Open the database and create its indexes. Call once per process."""
    database = AsyncMongoClient(url)[db_name]
    await init_beanie(database=database, document_models=DOCUMENT_MODELS)
    return database
