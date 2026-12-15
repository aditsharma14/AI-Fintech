"""Scenario eval for the agent (A5/A8): root-cause accuracy, tool-call validity, steps used, proposals stay proposals."""

from typing import Any
from agent.loop import investigate
from agent.scenarios import scenarios
from llm.client import LLMValidationError
from llm.provider import LLMTimeout


def run_agent_eval(llm: Any, retriever: Any = None) -> Any:
    rows, correct, calls, valid, steps, unusable = [], 0, 0, 0, 0, 0
    for name, bundle, expected in scenarios():
        try:
            out = investigate(llm, bundle, retriever)
        except (LLMValidationError, LLMTimeout):  # a model that cannot follow the protocol is a measured failure, not a crash
            unusable += 1
            rows.append({"scenario": name, "expected": expected, "got": "unusable_reply", "ok": False, "steps": 0, "proposal": "none"})
            continue
        ok = out["report"]["rootCause"] == expected
        correct += ok
        calls += len(out["trace"])
        valid += sum(1 for t in out["trace"] if t["valid"])
        steps += out["steps"]
        rows.append({"scenario": name, "expected": expected, "got": out["report"]["rootCause"], "ok": ok, "steps": out["steps"], "proposal": out["report"]["proposal"]["action"]})
    n = len(rows)
    return {
        "scenarios": n,
        "root_cause_accuracy": round(correct / n, 3),
        "tool_call_validity": round(valid / calls, 3) if calls else 1.0,
        "avg_steps": round(steps / n, 2),
        "unusable_replies": unusable,
        "rows": rows,
    }
