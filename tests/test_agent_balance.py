"""Tests for the balance tool and the chat turn that uses it.

The model is a stand-in: it calls the tool whenever the instructions tell it
to and the tool is on offer. So these tests prove the wiring (instructions
present, tool registered, tool answer returned to the model, real numbers in
the reply), not the judgement of a real model.
"""

import asyncio

import pytest

from mirza_core.agent.balance import get_account_balance, read_balance
from mirza_core.agent.contract import (
    check_agent_contract,
    load_agent_contract,
)
from mirza_core.agent.turn import Chatter, run_chat_turn

NO_ACCESS = "من به موجودی سکه‌هات دسترسی ندارم"

PHRASINGS = [
    "چقدر سکه دارم؟",
    "موجودی",
    "اعتبارم چقدره",
    "بدهی دارم؟",
    "ببینم حسابم چند تا سکه داره",
    "سکه هام رو بگو",
]

PREPAID = {"billing_mode": "prepaid", "available": "12.50", "unit": "سکه"}
POSTPAID_NO_DEBT = {
    "billing_mode": "postpaid",
    "leftover": "40",
    "remaining_headroom": "100",
    "outstanding_debt": "0",
    "unit": "سکه",
}
POSTPAID_DEBT = {
    "billing_mode": "postpaid",
    "leftover": "0",
    "remaining_headroom": "60.255",
    "outstanding_debt": "7",
    "unit": "سکه",
}


class FakeQuota:
    """Stands in for the saas client and remembers what was asked."""

    def __init__(self, answer: dict | Exception):
        self.answer = answer
        self.calls: list[tuple] = []

    async def get_quota(self, asset, user_id, workspace_id=None):
        self.calls.append((asset, user_id, workspace_id))
        if isinstance(self.answer, Exception):
            raise self.answer
        return self.answer


async def stand_in_model(instructions, tools, messages):
    """Calls get_account_balance when told to and offered it; else guesses."""
    told = "get_account_balance" in instructions
    offered = any(tool["name"] == "get_account_balance" for tool in tools)
    tool_answers = [m for m in messages if m["role"] == "tool"]
    if tool_answers:
        result = tool_answers[-1]["content"]
        if not result["ok"]:
            return {"text": "الان نتونستم موجودی رو بخونم، چند دقیقهٔ دیگه دوباره بپرس."}
        text = f"سکهٔ در دسترس: {result['available']}"
        if result["has_debt"]:
            text += f" و بدهی: {result['debt']}"
        return {"text": text}
    if told and offered:
        return {"tool": "get_account_balance"}
    return {"text": NO_ACCESS}


def chat(quota, text, channel="telegram", contract=None):
    contract = contract or load_agent_contract()
    chatter = Chatter(user_id="u1", channel=channel)
    return asyncio.run(run_chat_turn(stand_in_model, contract, quota, chatter, text))


# ---------- the contract ----------


def test_contract_has_no_problems():
    assert check_agent_contract(load_agent_contract()) == []


def test_instructions_say_mirza_owns_the_balance():
    text = load_agent_contract().instruction_text("fa")
    assert "get_account_balance" in text
    assert "هرگز نگو که به سکه" in text


def test_checker_catches_missing_tool_and_missing_prompt():
    contract = load_agent_contract()
    contract.tools = []
    contract.instructions = {"balance": {"fa": "سلام"}}
    problems = check_agent_contract(contract)
    assert "required tool get_account_balance is missing" in problems
    assert any("never mention get_account_balance" in p for p in problems)


# ---------- the tool ----------


def run_tool(answer):
    quota = FakeQuota(answer)
    return asyncio.run(get_account_balance(quota, "u1", "w1")), quota


def test_prepaid_balance():
    result, quota = run_tool(PREPAID)
    assert result["ok"] and result["available"] == "12.5"
    assert result["has_debt"] is False
    assert quota.calls == [("coin", "u1", "w1")]


def test_postpaid_without_debt():
    result, _ = run_tool(POSTPAID_NO_DEBT)
    assert (result["available"], result["debt"], result["credit_left"]) == (
        "40",
        "0",
        "100",
    )
    assert result["has_debt"] is False


def test_postpaid_with_debt():
    result, _ = run_tool(POSTPAID_DEBT)
    assert result["available"] == "0"
    assert result["debt"] == "7"
    assert result["has_debt"] is True
    assert result["credit_left"] == "60.26"


def test_legacy_answer_with_only_quota():
    assert read_balance({"quota": 3}).available == "3"


def test_service_down_says_unavailable_not_a_number():
    result, _ = run_tool(RuntimeError("saas down"))
    assert result == {"ok": False, "error": "balance_unavailable"}


# ---------- the chat turn ----------


@pytest.mark.parametrize("channel", ["telegram", "bale"])
@pytest.mark.parametrize("phrasing", PHRASINGS)
def test_any_phrasing_gets_the_real_balance(channel, phrasing):
    reply = chat(FakeQuota(PREPAID), phrasing, channel=channel)
    assert "12.5" in reply
    assert NO_ACCESS not in reply


def test_debt_is_part_of_the_answer():
    reply = chat(FakeQuota(POSTPAID_DEBT), "بدهی دارم؟")
    assert "بدهی: 7" in reply


def test_service_down_never_claims_no_access():
    reply = chat(FakeQuota(RuntimeError("down")), "چقدر سکه دارم؟")
    assert NO_ACCESS not in reply
    assert "دوباره بپرس" in reply


def test_without_the_registered_tool_the_wrong_answer_comes_back():
    # Guards the test itself: if the tool were not registered, the stand-in
    # model would give the wrong answer, so the tests above would fail.
    contract = load_agent_contract()
    contract.tools = []
    reply = chat(FakeQuota(PREPAID), "چقدر سکه دارم؟", contract=contract)
    assert reply == NO_ACCESS
