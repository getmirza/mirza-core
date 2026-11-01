"""Load the agent contract (instructions and tools) from contract/agent.yaml."""

from dataclasses import dataclass
from pathlib import Path

import yaml

from mirza_core.contract.skills import SUPPORTED_LANGUAGES

CONTRACT_PATH = Path(__file__).resolve().parents[2] / "contract" / "agent.yaml"

# The agent must always know it can read the balance.
REQUIRED_TOOLS = {"get_account_balance"}


@dataclass
class ToolSpec:
    id: str
    description: dict[str, str]   # language code -> what the model reads
    arguments: list[str]


@dataclass
class AgentContract:
    instructions: dict[str, dict[str, str]]   # instruction id -> language -> text
    tools: list[ToolSpec]

    def instruction_text(self, language: str) -> str:
        """All instructions for one language, joined into one text."""
        return "\n\n".join(
            labels[language].strip() for labels in self.instructions.values()
        )

    def tool_definitions(self, language: str) -> list[dict]:
        """Tools in the shape handed to the model."""
        return [
            {
                "name": tool.id,
                "description": tool.description[language].strip(),
                "arguments": tool.arguments,
            }
            for tool in self.tools
        ]


def load_agent_contract(path: Path = CONTRACT_PATH) -> AgentContract:
    data = yaml.safe_load(path.read_text(encoding="utf-8"))
    return AgentContract(
        instructions=data["instructions"],
        tools=[ToolSpec(**entry) for entry in data["tools"]],
    )


def check_agent_contract(contract: AgentContract) -> list[str]:
    """Return a list of problems. An empty list means the contract is fine."""
    problems = []
    for name, labels in contract.instructions.items():
        problems += _missing_languages(f"instruction {name}", labels)
    for tool in contract.tools:
        problems += _missing_languages(f"tool {tool.id}", tool.description)
    missing = REQUIRED_TOOLS - {tool.id for tool in contract.tools}
    problems += [f"required tool {tool_id} is missing" for tool_id in sorted(missing)]
    for language in SUPPORTED_LANGUAGES:
        text = contract.instruction_text(language)
        for tool_id in REQUIRED_TOOLS:
            if tool_id not in text:
                problems.append(f"[{language}] instructions never mention {tool_id}")
    return problems


def _missing_languages(where: str, labels: dict[str, str]) -> list[str]:
    return [
        f"{where}: no label for language {language}"
        for language in sorted(SUPPORTED_LANGUAGES - set(labels))
    ]
