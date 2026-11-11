"""Intake: accept a message once, create its case, and start the work.

A channel message is identified by channel, chat and message id. The unique
index on the case means a repeated message finds the case it made before and
never creates a second one. Starting work is idempotent too (the workflow id
is the case id), so calling start again is safe.
"""

import re
from dataclasses import dataclass
from typing import Protocol

from pymongo.errors import DuplicateKeyError

from mirza_core.case.models import ACTIVE_STATUSES, Case, Step, utcnow

# Kinds of content that the transcribe skill accepts today (contract/skills.yaml).
TRANSCRIBE_KINDS = {"voice", "audio"}

# A channel bot token must never reach the core or the database. Telegram file
# URLs contain the token, so the connector uploads the file to media first and
# passes the media URL. This check refuses a token-bearing URL at the door.
_CHANNEL_SECRET = re.compile(r"api\.telegram\.org|/bot\d|\d{6,}:[A-Za-z0-9_-]{30,}", re.IGNORECASE)


@dataclass(frozen=True)
class InboundVoice:
    channel: str
    chat_id: str
    message_id: str
    user_id: str
    kind: str
    file_url: str

    @property
    def inbound_key(self) -> str:
        return f"{self.channel}:{self.chat_id}:{self.message_id}"


class WorkStarter(Protocol):
    """Anything that can start the durable work of one case (Temporal in production)."""

    async def start(self, case_id: str) -> None: ...


async def accept(message: InboundVoice, starter: WorkStarter) -> Case:
    if message.kind not in TRANSCRIBE_KINDS:
        raise ValueError(f"kind {message.kind!r} is not supported yet")
    if _CHANNEL_SECRET.search(message.file_url):
        raise ValueError("file_url looks like a channel URL with a token; send a media URL")
    try:
        case = Case(
            user_id=message.user_id,
            channel=message.channel,
            inbound_key=message.inbound_key,
            kind=message.kind,
            file_url=message.file_url,
            steps=[Step(name="received", status="done", ended_at=utcnow())],
        )
        await case.insert()
    except DuplicateKeyError:
        case = await Case.find_one(Case.inbound_key == message.inbound_key)
        if case is None:
            raise
    await starter.start(str(case.id))
    return case


async def resume_unfinished(starter: WorkStarter) -> int:
    """Start the work of every case that is not finished. Run when a worker starts.

    This covers a core that stopped after it stored a case but before it
    started the workflow. Cases that are already running are skipped by the
    starter itself.
    """
    cases = await Case.find({"status": {"$in": sorted(ACTIVE_STATUSES)}}).to_list()
    for case in cases:
        await starter.start(str(case.id))
    return len(cases)
