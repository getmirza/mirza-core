""" "What happened?": the user's answer, read from the case record only."""

from dataclasses import dataclass

from mirza_core.case.models import Case


@dataclass
class CaseReport:
    case_code: str
    status: str
    failure_code: str | None
    text_id: str | None
    steps: list[dict]


def _seconds(step) -> float | None:
    if step.ended_at is None:
        return None
    return round((step.ended_at - step.started_at).total_seconds(), 3)


async def latest_case(user_id: str) -> Case | None:
    return await Case.find(Case.user_id == user_id).sort("-created_at").first_or_none()


async def what_happened(user_id: str) -> CaseReport | None:
    """The most recent case of this user, or None when there is none."""
    case = await latest_case(user_id)
    if case is None:
        return None
    return CaseReport(
        case_code=case.case_code,
        status=case.status,
        failure_code=case.failure_code,
        text_id=case.text_id,
        steps=[
            {
                "name": step.name,
                "status": step.status,
                "seconds": _seconds(step),
            }
            for step in case.steps
        ],
    )
