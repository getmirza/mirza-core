"""Tests for the skills catalog.

Part 1 checks the real catalog in contract/skills.yaml.
Part 2 shows that the checker really catches mistakes, using small
hand-made broken skills.
"""

from mirza_core.contract.skills import FreePath, Skill, check_skills, load_skills


# ---------- Part 1: the real catalog ----------

def test_catalog_has_no_problems():
    assert check_skills(load_skills()) == []


def test_catalog_has_all_mirza_skills():
    ids = {skill.id for skill in load_skills()}
    assert ids == {
        "transcribe", "ocr", "summary", "framework", "meeting_minutes",
        "translate", "subtitle", "webpage_read", "youtube_read",
    }


def test_owner_decision_youtube_is_not_free():
    # Decided 2026-10-29: YouTube is not supported on the free path,
    # and the user gets a clear message immediately.
    youtube = _skill_by_id("youtube_read")
    assert youtube.free_path.supported is False
    assert youtube.free_path.unsupported_message


def test_owner_decision_free_voice_runs_on_our_server():
    # Decided 2026-10-29: free speech-to-text uses a model on our own server.
    assert _skill_by_id("transcribe").free_path.engine == "local_asr"


def _skill_by_id(skill_id):
    return next(skill for skill in load_skills() if skill.id == skill_id)


# ---------- Part 2: the checker catches mistakes ----------

def _good_skill(**changes):
    """A valid skill. Each test breaks one field of it."""
    fields = dict(
        id="summary",
        name_fa="خلاصه",
        status="draft",
        inputs=["text"],
        output_language="source",
        template=["خلاصه"],
        free_path=FreePath(supported=True, engine="free_provider_llm"),
    )
    fields.update(changes)
    return Skill(**fields)


def test_good_skill_passes():
    assert check_skills([_good_skill()]) == []


def test_duplicate_id_is_caught():
    assert check_skills([_good_skill(), _good_skill()]) == [
        "summary: id is used more than once"
    ]


def test_empty_template_is_caught():
    assert check_skills([_good_skill(template=[])]) == [
        "summary: output template is empty"
    ]


def test_summary_that_changes_language_is_caught():
    assert check_skills([_good_skill(output_language="target")]) == [
        "summary: output_language must be source"
    ]


def test_unknown_input_is_caught():
    assert check_skills([_good_skill(inputs=["fax"])]) == [
        "summary: unknown inputs ['fax']"
    ]


def test_unsupported_without_message_is_caught():
    skill = _good_skill(free_path=FreePath(supported=False))
    assert check_skills([skill]) == [
        "summary: unsupported on free path but has no message"
    ]
