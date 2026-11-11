"""The case (پرونده): one record per request, with every step that touched it.

The case is the source of truth for "what happened". Steps are stored by name,
so a retried activity updates its step instead of adding a second one.
"""

from datetime import UTC, datetime
from typing import Any

from beanie import Document
from pydantic import BaseModel, Field
from pymongo import ASCENDING, IndexModel

# Unique only for documents that have the field as a string. Missing or null values
# do not collide (a plain sparse index would still treat null as a value in some cases).
STRING_ONLY = {"$type": "string"}

ACTIVE_STATUSES = {"received", "transcribing"}
FINAL_STATUSES = {"completed", "failed"}


def utcnow() -> datetime:
    return datetime.now(UTC)


class Step(BaseModel):
    name: str
    status: str = "running"  # running | done | failed
    started_at: datetime = Field(default_factory=utcnow)
    ended_at: datetime | None = None
    # Facts about the step, e.g. the provider task id or usage id. Never secrets.
    detail: dict[str, Any] = Field(default_factory=dict)


class Case(Document):
    user_id: str
    channel: str
    # Same message from the same channel always maps to the same case.
    inbound_key: str | None = None
    kind: str  # category, e.g. "voice" or "audio"
    file_url: str
    status: str = "received"
    failure_code: str | None = None
    failure_message: str | None = None  # a sentence for the user, when there is one
    provider_task_uid: str | None = None
    text_id: str | None = None
    steps: list[Step] = Field(default_factory=list)
    created_at: datetime = Field(default_factory=utcnow)
    updated_at: datetime = Field(default_factory=utcnow)

    class Settings:
        name = "cases"
        indexes = [
            IndexModel([("user_id", ASCENDING), ("created_at", ASCENDING)]),
            IndexModel(
                [("inbound_key", ASCENDING)],
                unique=True,
                partialFilterExpression={"inbound_key": STRING_ONLY},
            ),
        ]

    @property
    def case_code(self) -> str:
        """The short code the user and the admin quote: last 8 characters of the id."""
        return str(self.id)[-8:]

    def find_step(self, name: str) -> Step | None:
        return next((step for step in self.steps if step.name == name), None)

    def begin_step(self, name: str, **detail: Any) -> Step:
        """Start a step, or return the running one (a retry keeps the first start time)."""
        step = self.find_step(name)
        if step is None:
            step = Step(name=name, detail=detail)
            self.steps.append(step)
        elif step.status != "done":
            step.status = "running"
            step.detail.update(detail)
        return step

    def finish_step(self, name: str, status: str = "done", **detail: Any) -> None:
        step = self.find_step(name) or self.begin_step(name)
        step.status = status
        step.ended_at = utcnow()
        step.detail.update(detail)
