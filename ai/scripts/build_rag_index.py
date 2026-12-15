"""Rebuild the Ops Copilot vector index from docs/ with the configured embedding provider (LLM_PROVIDER=fake|ollama)."""

import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

from llm.provider import provider_from_env  # noqa: E402
from rag.retrieve import build_index  # noqa: E402
from rag.service import INDEX_DIR  # noqa: E402

if __name__ == "__main__":
    docs = sys.argv[1] if len(sys.argv) > 1 else os.path.join(os.path.dirname(__file__), "..", "..", "docs")
    provider = provider_from_env()
    n = build_index(docs, provider, os.environ.get("RAG_INDEX_DIR", INDEX_DIR))
    print(f"indexed {n} chunks with {provider.embed_model}")
