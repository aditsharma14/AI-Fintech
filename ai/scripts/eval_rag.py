"""Run the Ops Copilot eval with the configured provider (LLM_PROVIDER=fake|ollama) and write a labelled JSON report."""

import json
import os
import sys
from typing import Any

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

from llm.client import LLMClient  # noqa: E402
from llm.provider import provider_from_env  # noqa: E402
from rag.chunker import load_chunks  # noqa: E402
from rag.copilot import Copilot, extractive_responder  # noqa: E402
from rag.evaluate import load_eval, retrieval_metrics, run_eval  # noqa: E402
from rag.retrieve import Retriever  # noqa: E402

DOCS = os.path.join(os.path.dirname(__file__), "..", "..", "docs")

if __name__ == "__main__":
    provider = provider_from_env()
    if provider.name == "fake":
        provider.responder = extractive_responder
    chunks = load_chunks(DOCS)
    retriever = Retriever(chunks, provider.embed([c.heading + "\n" + c.text for c in chunks]), provider)
    data = load_eval()
    if os.environ.get("EVAL_RETRIEVAL_ONLY") == "1":  # embeddings only: skips the slow generation pass on CPU-only machines
        out: dict[str, Any] = {"retrieval": {m: retrieval_metrics(retriever, data["answerable"], m) for m in ("bm25", "dense", "hybrid")}, "answers": None}
    else:
        out = run_eval(retriever, Copilot(retriever, LLMClient(provider)), data)
    out.update(provider=provider.name, model=provider.model, embed_model=provider.embed_model, chunks=len(chunks), questions=len(data["answerable"]) + len(data["unanswerable"]))
    path = sys.argv[1] if len(sys.argv) > 1 else os.path.join(os.path.dirname(__file__), "..", "reports", f"rag_eval_{provider.name}.json")
    with open(path, "w", encoding="utf-8") as fh:
        json.dump(out, fh, indent=2)
    print(json.dumps(out["retrieval"]), json.dumps(out["answers"]), flush=True)
