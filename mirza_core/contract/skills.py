"""Load the skills catalog and check it against the contract rules.

The catalog lives in contract/skills.yaml. This module only reads it and
reports problems; it never changes it.
"""

from dataclasses import dataclass
from pathlib import Path

import yaml

# mirza_core/contract/skills.py -> three levels up is the repository root.
CATALOG_PATH = Path(__file__).resolve().parents[2] / "contract" / "skills.yaml"

# Every kind of content a skill may accept.
KNOWN_INPUTS = {
    "voice", "audio", "video", "image", "pdf", "document", "text", "link",
    "youtube_link",
}

# Free engines that run on our own server or on free provider models.
KNOWN_FREE_ENGINES = {"local_asr", "local_ocr", "free_provider_llm"}

# Only translation may change the language of the output.
# (Owner rule: output keeps the source language unless the user asked to translate.)
SKILLS_THAT_CHANGE_LANGUAGE = {"translate"}


@dataclass
class FreePath:
    supported: bool
    engine: str | None = None
    unsupported_message: str | None = None


@dataclass
class Skill:
    id: str
    name_fa: str
    status: str
    inputs: list[str]
    output_language: str
    template: list[str]
    free_path: FreePath


def load_skills(path: Path = CATALOG_PATH) -> list[Skill]:
    """Read the YAML file and turn each entry into a Skill."""
    data = yaml.safe_load(path.read_text(encoding="utf-8"))
    skills = []
    for entry in data["skills"]:
        free_path = FreePath(**entry.pop("free_path"))
        skills.append(Skill(free_path=free_path, **entry))
    return skills


def check_skills(skills: list[Skill]) -> list[str]:
    """Return a list of problems. An empty list means the catalog is fine."""
    problems = []

    ids = [skill.id for skill in skills]
    for skill_id in set(ids):
        if ids.count(skill_id) > 1:
            problems.append(f"{skill_id}: id is used more than once")

    for skill in skills:
        problems += _check_one_skill(skill)

    return problems


def _check_one_skill(skill: Skill) -> list[str]:
    problems = []

    if skill.status not in {"draft", "approved"}:
        problems.append(f"{skill.id}: status must be draft or approved")

    unknown_inputs = set(skill.inputs) - KNOWN_INPUTS
    if unknown_inputs:
        problems.append(f"{skill.id}: unknown inputs {sorted(unknown_inputs)}")

    if not skill.template:
        problems.append(f"{skill.id}: output template is empty")

    expected_language = "target" if skill.id in SKILLS_THAT_CHANGE_LANGUAGE else "source"
    if skill.output_language != expected_language:
        problems.append(f"{skill.id}: output_language must be {expected_language}")

    problems += _check_free_path(skill)
    return problems


def _check_free_path(skill: Skill) -> list[str]:
    free = skill.free_path

    if free.supported:
        if free.engine not in KNOWN_FREE_ENGINES:
            return [f"{skill.id}: free path needs a known engine, got {free.engine!r}"]
        return []

    # Not supported for free: the user must get a clear message right away
    # instead of waiting. ("No request goes unanswered.")
    if not free.unsupported_message:
        return [f"{skill.id}: unsupported on free path but has no message"]
    return []
