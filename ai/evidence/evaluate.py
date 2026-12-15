"""Evidence pack eval (A8): over the incident bundles, how many claims survive validation, how many the model fabricated (dropped), and coverage."""

from typing import Any

from agent.scenarios import scenarios
from evidence.pack import build_pack
from llm.client import LLMClient


def run_evidence_eval(llm: LLMClient, reason: str = "general") -> dict[str, Any]:
    rows = []
    for name, bundle, _ in scenarios():
        try:
            pack = build_pack(llm, bundle, reason)
            rows.append({"scenario": name, "kept": len(pack["claims"]), "dropped": pack["dropped"], "facts": len(pack["facts"]), "error": None})
        except Exception as e:  # an unusable model reply is a measured failure, not a crash
            rows.append({"scenario": name, "kept": 0, "dropped": 0, "facts": 0, "error": type(e).__name__})
    kept, dropped = sum(r["kept"] for r in rows), sum(r["dropped"] for r in rows)
    total = kept + dropped
    return {
        "scenarios": len(rows),
        "packsWithClaims": sum(1 for r in rows if r["kept"] > 0) / len(rows),
        "fabricationRate": dropped / total if total else 0.0,
        "errorRate": sum(1 for r in rows if r["error"]) / len(rows),
        "rows": rows,
    }
