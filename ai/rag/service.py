"""Wire the Copilot from the environment: provider, index (built on first use, rebuilt by scripts/build_rag_index.py), LLM client (A3)."""

from typing import Any
import os

from llm.client import LLMClient
from llm.provider import FakeProvider, provider_from_env
from rag.copilot import Copilot, extractive_responder
from rag.retrieve import build_index, load_retriever

INDEX_DIR = os.path.join(os.path.dirname(__file__), "index")


def make_copilot(docs_dir: Any, index_dir: Any = None, provider: Any = None, observer: Any = None) -> Any:
    provider = provider or provider_from_env()
    if isinstance(provider, FakeProvider) and provider.responder is None and provider.script is None:
        provider.responder = extractive_responder  # the CI stand-in answers extractively, with citations
    index_dir = index_dir or os.environ.get("RAG_INDEX_DIR", INDEX_DIR)
    try:
        retriever = load_retriever(index_dir, provider)
    except (FileNotFoundError, RuntimeError):
        build_index(docs_dir, provider, index_dir)
        retriever = load_retriever(index_dir, provider)
    return Copilot(retriever, LLMClient(provider, observer=observer))
