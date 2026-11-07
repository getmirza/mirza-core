"""One chat turn: the model may call tools, then answers.

This is the smallest version of the loop in the technical plan (section 8):
the model gets the instructions and the tool list, may ask for a tool, and
the tool answer goes back to it. The durable, retried version (Temporal
activities, step caps) replaces this later; the contract it uses stays.
"""

from collections.abc import Awaitable, Callable
from dataclasses import dataclass

from mirza_core.agent.balance import QuotaSource, get_account_balance
from mirza_core.agent.contract import AgentContract

# A model call: (instructions, tool list, messages) -> {"text": ...} or
# {"tool": name}. The real one is a call to ai-toolkit.
ModelCall = Callable[[str, list[dict], list[dict]], Awaitable[dict]]

MAX_TOOL_CALLS = 3


@dataclass
class Chatter:
    """Who is chatting, and on which channel (telegram, bale, ...)."""

    user_id: str
    channel: str
    workspace_id: str | None = None
    language: str = "fa"


async def run_chat_turn(
    model: ModelCall,
    contract: AgentContract,
    quota_source: QuotaSource,
    chatter: Chatter,
    user_text: str,
) -> str:
    instructions = contract.instruction_text(chatter.language)
    tools = contract.tool_definitions(chatter.language)
    messages = [{"role": "user", "content": user_text}]
    for _ in range(MAX_TOOL_CALLS):
        reply = await model(instructions, tools, messages)
        if "tool" not in reply:
            return reply["text"]
        result = await _run_tool(reply["tool"], quota_source, chatter)
        messages.append({"role": "tool", "name": reply["tool"], "content": result})
    # Step cap reached: ask once more with no tools so the user gets an answer.
    return (await model(instructions, [], messages))["text"]


async def _run_tool(name: str, quota_source: QuotaSource, chatter: Chatter) -> dict:
    if name == "get_account_balance":
        return await get_account_balance(
            quota_source, chatter.user_id, chatter.workspace_id
        )
    return {"ok": False, "error": "unknown_tool"}
