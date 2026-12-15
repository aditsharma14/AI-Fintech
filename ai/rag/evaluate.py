"""Evaluate retrieval and answering against the labelled question set (A3/A8): recall@5, MRR, groundedness, "I don't know" accuracy."""

from typing import Any
import json
import os

from llm.client import LLMValidationError
from llm.provider import LLMTimeout
from rag.copilot import IDK, _support

EVAL_PATH = os.path.join(os.path.dirname(__file__), "eval_set.json")
SUPPORT_MIN = 0.5


def load_eval(path: Any = EVAL_PATH) -> Any:
    with open(path, encoding="utf-8") as fh:
        return json.load(fh)


def retrieval_metrics(retriever: Any, items: Any, mode: Any, k: int = 5, depth: int = 10) -> Any:
    hits, rr = 0, 0.0
    for it in items:
        ranked = [c.id for c, _ in retriever.search(it["q"], depth, mode)]
        ranks = [ranked.index(e) + 1 for e in it["expect"] if e in ranked]
        hits += bool(ranks and min(ranks) <= k)
        rr += 1.0 / min(ranks) if ranks else 0.0
    n = len(items)
    return {"recall@5": round(hits / n, 3), "mrr": round(rr / n, 3)}


def _ask(copilot: Any, question: Any, failures: Any) -> Any:
    """A model that times out or cannot produce valid output is a measured failure (counted, not answered, not a refusal)."""
    try:
        return copilot.ask(question)
    except (LLMTimeout, LLMValidationError):
        failures.append(question)
        return {"answerable": False, "answer": "", "sentences": [], "retrieved": []}


def answer_metrics(copilot: Any, data: Any) -> Any:
    """groundedness: of all sentences emitted, the share that cite a retrieved chunk and are supported by its text.
    idk_accuracy: unanswerable questions refused. answer_rate: answerable questions that got an answer."""
    by_id = {c.id: c for c in copilot.retriever.chunks}
    sentences = grounded = 0
    failures: list[Any] = []
    answered = 0
    for it in data["answerable"]:
        res = _ask(copilot, it["q"], failures)
        answered += res["answerable"]
        for s in res["sentences"]:
            sentences += 1
            ok = s["cites"] and all(c in res["retrieved"] for c in s["cites"])
            ok = ok and all(_support(s["text"], by_id[c].text) >= SUPPORT_MIN for c in s["cites"])
            grounded += bool(ok)
    refused = sum(_ask(copilot, it["q"], failures)["answer"] == IDK for it in data["unanswerable"])
    return {
        "groundedness": round(grounded / sentences, 3) if sentences else 0.0,
        "answer_rate": round(answered / len(data["answerable"]), 3),
        "idk_accuracy": round(refused / len(data["unanswerable"]), 3),
        "questions": len(data["answerable"]) + len(data["unanswerable"]),
        "model_failures": len(failures),
    }


def run_eval(retriever: Any, copilot: Any, data: Any = None) -> Any:
    data = data or load_eval()
    return {
        "retrieval": {m: retrieval_metrics(retriever, data["answerable"], m) for m in ("bm25", "dense", "hybrid")},
        "answers": answer_metrics(copilot, data),
    }
