"""Run the agent, RAG and evidence-pack evals against a local Ollama model and write ONE dated report.

    OLLAMA_MODEL=qwen2.5:7b-instruct python scripts/eval-ollama.py [--only agent|rag|evidence] [--limit N]

If the requested model is not installed it falls back to the first installed one from PREFERRED and records which was used.
The fake-provider numbers are a pipeline check; the numbers in this report are the model's.
"""

from typing import Any
import argparse
import datetime
import json
import os
import sys
import urllib.request

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

from agent.evaluate import run_agent_eval  # noqa: E402
from evidence.evaluate import run_evidence_eval  # noqa: E402
from llm.client import LLMClient  # noqa: E402
from llm.provider import OllamaProvider  # noqa: E402
from rag.chunker import load_chunks  # noqa: E402
from rag.copilot import Copilot  # noqa: E402
from rag.evaluate import load_eval, run_eval  # noqa: E402
from rag.retrieve import Retriever  # noqa: E402

DOCS = os.path.join(os.path.dirname(__file__), "..", "..", "docs")
PREFERRED = ("qwen2.5:7b-instruct", "llama3.1:latest", "qwen3:4b", "llama3.2:3b")


def installed(base_url: Any) -> Any:
    with urllib.request.urlopen(base_url + "/api/tags", timeout=10) as r:  # noqa: S310 - local Ollama only
        return {m["name"] for m in json.load(r)["models"]}


def pick_model(want: Any, have: Any) -> Any:
    for m in (want, *PREFERRED):
        if m in have:
            return m
    raise SystemExit(f"none of {[want, *PREFERRED]} is installed; have {sorted(have)}")


def save(out: Any, only: Any) -> Any:
    name = f"ollama_{out['date']}_{out['model'].replace(':', '-')}{'_' + only if only else ''}.json"
    path = os.path.join(os.path.dirname(__file__), "..", "reports", name)
    with open(path, "w", encoding="utf-8") as fh:
        json.dump(out, fh, indent=2, default=str)
    return path


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--only", choices=("agent", "rag", "evidence"))
    ap.add_argument("--limit", type=int, default=0, help="first N RAG answer questions (CPU machines)")
    args = ap.parse_args()
    base = os.environ.get("OLLAMA_URL", "http://localhost:11434")
    model = pick_model(os.environ.get("OLLAMA_MODEL", PREFERRED[0]), installed(base))
    provider = OllamaProvider(base_url=base, model=model, embed_model=os.environ.get("OLLAMA_EMBED_MODEL", "nomic-embed-text"), timeout=int(os.environ.get("OLLAMA_TIMEOUT", "300")))
    llm = LLMClient(provider, retries=1)
    out = {"provider": "ollama", "model": model, "requestedModel": os.environ.get("OLLAMA_MODEL", PREFERRED[0]), "embedModel": provider.embed_model, "date": datetime.date.today().isoformat()}
    if args.only in (None, "agent"):
        out["agent"] = run_agent_eval(llm)
        print("agent", {k: v for k, v in out["agent"].items() if k != "rows"}, flush=True)
        save(out, args.only)
    if args.only in (None, "evidence"):
        out["evidence"] = run_evidence_eval(llm)
        print("evidence", {k: v for k, v in out["evidence"].items() if k != "rows"}, flush=True)
        save(out, args.only)
    if args.only in (None, "rag"):
        chunks = load_chunks(DOCS)
        retriever = Retriever(chunks, provider.embed([c.heading + "\n" + c.text for c in chunks]), provider)
        data = load_eval()
        if args.limit:
            data = {**data, "answerable": data["answerable"][: args.limit], "unanswerable": data["unanswerable"][: max(1, args.limit // 4)]}
        out["rag"] = run_eval(retriever, Copilot(retriever, llm), data)
        out["rag"]["questions"] = len(data["answerable"]) + len(data["unanswerable"])
        print("rag", json.dumps(out["rag"]), flush=True)
    out["accounting"] = vars(llm.accounting) | {"latencies_ms": None}
    path = save(out, args.only)
    print("wrote", os.path.normpath(path))


if __name__ == "__main__":
    main()
