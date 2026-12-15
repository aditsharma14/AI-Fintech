"""Wire the investigator from the Copilot's provider and index (A5)."""

from typing import Any
from agent.loop import investigate
from agent.planner import planner_responder
from llm.provider import FakeProvider
from llm.client import LLMClient


def make_investigator(copilot: Any) -> Any:
    provider = copilot.llm.provider
    if isinstance(provider, FakeProvider) and provider.responder is not None:
        # The copilot's fake answers extractively; the investigator needs its own rule-based planner.
        client = LLMClient(FakeProvider(responder=planner_responder), observer=copilot.llm.observer)
    else:
        client = copilot.llm
    return lambda bundle: investigate(client, bundle, copilot.retriever)
