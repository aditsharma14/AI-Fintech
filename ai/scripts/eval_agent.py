"""Run the agent scenario eval with the configured provider (LLM_PROVIDER=fake|ollama) and write a labelled JSON report."""

import json
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

from agent.evaluate import run_agent_eval  # noqa: E402
from agent.planner import planner_responder  # noqa: E402
from llm.client import LLMClient  # noqa: E402
from llm.provider import provider_from_env  # noqa: E402

if __name__ == "__main__":
    provider = provider_from_env()
    if provider.name == "fake":
        provider.responder = planner_responder
    out = run_agent_eval(LLMClient(provider, retries=1))
    out.update(provider=provider.name, model=provider.model)
    path = sys.argv[1] if len(sys.argv) > 1 else os.path.join(os.path.dirname(__file__), "..", "reports", f"agent_eval_{provider.name}.json")
    with open(path, "w", encoding="utf-8") as fh:
        json.dump(out, fh, indent=2)
    print({k: v for k, v in out.items() if k != "rows"})
