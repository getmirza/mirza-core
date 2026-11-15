"""Runtime settings from environment variables. Secrets are required, never defaulted."""

import os
from dataclasses import dataclass


@dataclass(frozen=True)
class Settings:
    mongo_url: str
    mongo_db: str
    temporal_address: str
    temporal_namespace: str
    task_queue: str
    toolkit_base_url: str
    toolkit_api_key: str
    transcribe_model: str
    poll_seconds: float
    heartbeat_seconds: int
    start_to_close_seconds: int
    outage_budget_seconds: float
    unknown_budget_seconds: float
    # Resend a create whose answer was lost, under the same Idempotency-Key.
    # Turn on only once ai-toolkit honours the key (feature/transcribe-idempotency);
    # an ai-toolkit without it would make a second task and bill twice.
    idempotent_submit: bool = False

    @classmethod
    def from_env(cls, env: dict[str, str] | None = None) -> "Settings":
        env = dict(os.environ if env is None else env)
        return cls(
            mongo_url=env["MIRZA_CORE_MONGO_URL"],
            mongo_db=env.get("MIRZA_CORE_MONGO_DB", "mirza_core"),
            temporal_address=env.get("MIRZA_CORE_TEMPORAL_ADDRESS", "localhost:7233"),
            temporal_namespace=env.get("MIRZA_CORE_TEMPORAL_NAMESPACE", "default"),
            task_queue=env.get("MIRZA_CORE_TASK_QUEUE", "core"),
            toolkit_base_url=env["MIRZA_CORE_TOOLKIT_URL"],
            toolkit_api_key=env["MIRZA_CORE_TOOLKIT_API_KEY"],
            transcribe_model=env.get("MIRZA_CORE_TRANSCRIBE_MODEL", "mirza-stt"),
            poll_seconds=float(env.get("MIRZA_CORE_POLL_SECONDS", "5")),
            heartbeat_seconds=int(env.get("MIRZA_CORE_HEARTBEAT_SECONDS", "60")),
            start_to_close_seconds=int(env.get("MIRZA_CORE_START_TO_CLOSE_SECONDS", "7200")),
            # How long ai-toolkit may be unreachable (5xx, timeouts) before a job fails.
            outage_budget_seconds=float(env.get("MIRZA_CORE_OUTAGE_BUDGET_SECONDS", "900")),
            # How long a status other than pending/done/failed (e.g. "paused") may last.
            unknown_budget_seconds=float(env.get("MIRZA_CORE_UNKNOWN_BUDGET_SECONDS", "1800")),
            idempotent_submit=env.get("MIRZA_CORE_IDEMPOTENT_SUBMIT", "").lower()
            in {"1", "true", "yes"},
        )
